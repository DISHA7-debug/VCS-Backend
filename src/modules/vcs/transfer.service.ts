import crypto from "node:crypto";
import type { Types } from "mongoose";
import { CommitModel } from "../../db/models/Commit";
import {
  PushSessionModel,
  type PushFinalizeResult,
  type PushSessionBlobEntry,
} from "../../db/models/PushSession";
import { RepoBlobModel } from "../../db/models/RepoBlob";
import type { RepositoryDocument } from "../../db/models/Repository";
import { LIMITS } from "../../config/constants";
import { logger } from "../../config/logger";
import {
  BLOB_KEY_REGEX,
  buildBlobObjectKey,
  buildRepoObjectsPrefix,
  createStorageProviderFromEnv,
  sha256HexToBase64,
  type StorageProvider,
} from "../../services/storage";
import { ApiError } from "../../utils/apiError";
import { recordAuditLog } from "../audit/audit.service";
import type { SessionMeta } from "../auth/auth.service";
import { assertUserMayPublishPublicRepo, extractObjectId } from "../repos/repos.service";
import { recordDailyPushActivity } from "../users/activity.service";
import { releaseRepoStorageBytes, reserveStorageQuotaAtomic } from "../storage/quota.service";
import { findRepoBranch, updateBranchHeadOptimistic, validateBranchName } from "./branch.service";
import {
  findKnownCommitHashes,
  insertCommitsIdempotently,
  verifyAndNormalizeCommit,
  type CommitPayloadInput,
  type VerifiedCommitData,
} from "./commit.service";

export interface PushInitInput {
  branch: string;
  expectedOldHead: string | null;
  newHead?: string;
  commits: CommitPayloadInput[];
  blobs?: Array<{ hash: string; size: number }>;
  blobHashes?: string[];
}

export interface PushFinalizeInput {
  pushId: string;
  branch: string;
  expectedOldHead: string | null;
  newHead: string;
  commits: CommitPayloadInput[];
}

export interface PresignedUploadTarget {
  hash: string;
  size: number;
  putUrl: string;
  expiresInSeconds: number;
  requiredHeaders: Record<string, string>;
}

export interface PullCommitDto {
  hash: string;
  parents: string[];
  treeHash: string;
  tree: VerifiedCommitData["tree"];
  author: VerifiedCommitData["author"];
  message: string;
  committedAt: Date;
}

const STORAGE_CONCURRENCY = 20;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]!);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

async function withStorageGuard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(
      503,
      "STORAGE_UNAVAILABLE",
      "Object storage service is temporarily unavailable"
    );
  }
}

function collectDeclaredBlobSizes(
  verifiedCommits: readonly VerifiedCommitData[]
): Map<string, number> {
  const sizes = new Map<string, number>();

  for (const commit of verifiedCommits) {
    for (const entry of commit.tree) {
      if (entry.size > LIMITS.MAX_FILE_SIZE_BYTES) {
        throw ApiError.badRequest(
          "FILE_TOO_LARGE",
          `Blob ${entry.blob} exceeds max file size (${LIMITS.MAX_FILE_SIZE_BYTES} bytes)`
        );
      }
      const existing = sizes.get(entry.blob);
      if (existing !== undefined && existing !== entry.size) {
        throw ApiError.badRequest(
          "BLOB_SIZE_MISMATCH",
          `Conflicting declared sizes for blob ${entry.blob}`
        );
      }
      sizes.set(entry.blob, entry.size);
    }
  }

  return sizes;
}

function resolveCandidateBlobsForInit(
  declaredMap: Map<string, number>,
  input: PushInitInput
): Array<{ hash: string; size: number }> {
  if (input.blobs) {
    const deduped = new Map<string, number>();
    for (const b of input.blobs) {
      const treeSize = declaredMap.get(b.hash);
      if (treeSize !== undefined && treeSize !== b.size) {
        throw ApiError.badRequest(
          "BLOB_SIZE_MISMATCH",
          `Declared size for blob ${b.hash} does not match commit tree entry`
        );
      }
      const prev = deduped.get(b.hash);
      if (prev !== undefined && prev !== b.size) {
        throw ApiError.badRequest(
          "BLOB_SIZE_MISMATCH",
          `Conflicting declared sizes for blob ${b.hash}`
        );
      }
      deduped.set(b.hash, b.size);
    }
    return [...deduped.entries()].map(([hash, size]) => ({ hash, size }));
  }

  if (input.blobHashes) {
    const dedupedHashes = [...new Set(input.blobHashes)];
    return dedupedHashes.map((hash) => {
      const size = declaredMap.get(hash);
      if (size === undefined) {
        throw ApiError.badRequest(
          "UNREFERENCED_BLOB",
          `Blob hash ${hash} must appear in at least one submitted commit tree when blobs sizes are omitted`
        );
      }
      return { hash, size };
    });
  }

  if (declaredMap.size > LIMITS.MAX_BLOBS_PER_PRESIGN_CALL) {
    throw ApiError.badRequest(
      "TOO_MANY_BLOBS",
      `At most ${LIMITS.MAX_BLOBS_PER_PRESIGN_CALL} blobs can be presigned per init call`
    );
  }

  return [...declaredMap.entries()].map(([hash, size]) => ({ hash, size }));
}

async function assertBranchReadyForPush(
  repoId: string,
  branchName: string,
  expectedOldHead: string | null
): Promise<void> {
  const existing = await findRepoBranch(repoId, branchName);
  if (!existing) {
    if (expectedOldHead !== null) {
      throw ApiError.conflict(
        `Branch '${branchName}' does not exist yet (non-fast-forward)`,
        "NON_FAST_FORWARD"
      );
    }
    return;
  }

  if (existing.protected) {
    throw ApiError.forbidden(`Branch '${branchName}' is protected`, "PROTECTED_BRANCH");
  }

  if (existing.head !== expectedOldHead) {
    throw ApiError.conflict(
      "Branch head changed concurrently (non-fast-forward)",
      "NON_FAST_FORWARD"
    );
  }
}

async function assertCommitGraphAndFastForward(params: {
  repoId: string;
  verifiedCommits: readonly VerifiedCommitData[];
  expectedOldHead: string | null;
  targetHead: string;
}): Promise<void> {
  const commitsByHash = new Map<string, VerifiedCommitData>();
  for (const commit of params.verifiedCommits) {
    commitsByHash.set(commit.hash, commit);
  }

  const headInBatch = commitsByHash.has(params.targetHead);
  if (!headInBatch) {
    const headInDb = await CommitModel.exists({
      repo: params.repoId,
      hash: params.targetHead,
    });
    if (!headInDb) {
      throw ApiError.badRequest(
        "MISSING_TARGET_HEAD",
        `Target head commit '${params.targetHead}' was not included in commits[]`
      );
    }
  }

  const externalParentHashes = new Set<string>();
  for (const commit of params.verifiedCommits) {
    for (const parentHash of commit.parents) {
      if (!commitsByHash.has(parentHash)) {
        externalParentHashes.add(parentHash);
      }
    }
  }

  if (externalParentHashes.size > 0) {
    const knownExternal = await findKnownCommitHashes(params.repoId, [...externalParentHashes]);
    for (const parentHash of externalParentHashes) {
      if (!knownExternal.has(parentHash)) {
        throw ApiError.badRequest(
          "MISSING_PARENT_COMMIT",
          `Parent commit '${parentHash}' does not exist in repository`
        );
      }
    }
  }

  if (params.expectedOldHead === null || params.targetHead === params.expectedOldHead) {
    return;
  }

  const visited = new Set<string>();
  const queue: string[] = [params.targetHead];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);

    if (current === params.expectedOldHead) {
      return;
    }

    const batchCommit = commitsByHash.get(current);
    if (batchCommit) {
      for (const p of batchCommit.parents) {
        if (!visited.has(p)) queue.push(p);
      }
      continue;
    }

    const dbCommit = await CommitModel.findOne({
      repo: params.repoId,
      hash: current,
    })
      .select("parents")
      .lean<{ parents?: string[] } | null>();
    if (dbCommit?.parents) {
      for (const p of dbCommit.parents) {
        if (!visited.has(p)) queue.push(p);
      }
    }
  }

  throw ApiError.conflict(
    `Target commit '${params.targetHead}' is not a fast-forward descendant of '${params.expectedOldHead}'`,
    "NON_FAST_FORWARD"
  );
}

/**
 * Deletes uploaded-but-unfinalized S3 objects owned by a released or expired push session,
 * sparing any blob already recorded in RepoBlobModel, needed by another live pending session,
 * or explicitly preserved for a same-branch partial-upload retry.
 */
async function deleteUnrecordedSessionBlobs(
  repoId: string,
  blobs: readonly PushSessionBlobEntry[],
  storage: StorageProvider,
  preservedHashes?: ReadonlySet<string>
): Promise<number> {
  const candidates = [...new Set(blobs.map((b) => b.hash))].filter((h) => !preservedHashes?.has(h));
  if (candidates.length === 0) return 0;

  const now = new Date();
  const [recorded, activeOtherSessions] = await Promise.all([
    RepoBlobModel.find({ repo: repoId, hash: { $in: candidates } })
      .select("hash")
      .lean<Array<{ hash: string }>>(),
    PushSessionModel.find({
      repo: repoId,
      status: { $in: ["pending", "finalizing"] },
      expiresAt: { $gt: now },
    })
      .select("unrecordedBlobs.hash")
      .lean<Array<{ unrecordedBlobs?: Array<{ hash: string }> }>>(),
  ]);

  const keepSet = new Set(recorded.map((r) => r.hash));
  for (const s of activeOtherSessions) {
    for (const b of s.unrecordedBlobs ?? []) {
      keepSet.add(b.hash);
    }
  }

  const toDelete = candidates.filter((h) => !keepSet.has(h));
  if (toDelete.length === 0) return 0;

  await mapWithConcurrency(toDelete, STORAGE_CONCURRENCY, async (hash) => {
    await storage.delete(buildBlobObjectKey(repoId, hash)).catch(() => undefined);
  });

  return toDelete.length;
}

async function releasePendingSessionDoc(
  session: {
    _id: Types.ObjectId;
    repo: Types.ObjectId | string;
    repoOwner: Types.ObjectId | string;
    reservedBytes: number;
    unrecordedBlobs?: PushSessionBlobEntry[];
  },
  storage: StorageProvider,
  preservedHashes?: ReadonlySet<string>
): Promise<boolean> {
  const claimed = await PushSessionModel.findOneAndUpdate(
    { _id: session._id, status: "pending" },
    { $set: { status: "released" } },
    { returnDocument: "before" }
  )
    .select("repo repoOwner reservedBytes unrecordedBlobs")
    .lean<{
      repo: Types.ObjectId;
      repoOwner: Types.ObjectId;
      reservedBytes: number;
      unrecordedBlobs?: PushSessionBlobEntry[];
    } | null>();

  if (!claimed) {
    return false;
  }

  const repoId = String(claimed.repo);
  await releaseRepoStorageBytes(repoId, String(claimed.repoOwner), claimed.reservedBytes);
  await deleteUnrecordedSessionBlobs(
    repoId,
    claimed.unrecordedBlobs ?? [],
    storage,
    preservedHashes
  );
  return true;
}

export async function sweepExpiredPushSessions(
  storage: StorageProvider = createStorageProviderFromEnv()
): Promise<{ releasedSessions: number; deletedObjects: number }> {
  const now = new Date();
  const expired = await PushSessionModel.find({
    status: "pending",
    expiresAt: { $lte: now },
  })
    .select("_id repo repoOwner reservedBytes unrecordedBlobs")
    .lean<
      Array<{
        _id: Types.ObjectId;
        repo: Types.ObjectId;
        repoOwner: Types.ObjectId;
        reservedBytes: number;
        unrecordedBlobs?: PushSessionBlobEntry[];
      }>
    >();

  let releasedSessions = 0;
  let deletedObjects = 0;

  for (const session of expired) {
    const claimed = await PushSessionModel.findOneAndUpdate(
      { _id: session._id, status: "pending" },
      { $set: { status: "released" } },
      { returnDocument: "before" }
    )
      .select("repo repoOwner reservedBytes unrecordedBlobs")
      .lean<{
        repo: Types.ObjectId;
        repoOwner: Types.ObjectId;
        reservedBytes: number;
        unrecordedBlobs?: PushSessionBlobEntry[];
      } | null>();

    if (!claimed) continue;
    releasedSessions++;
    const repoId = String(claimed.repo);
    await releaseRepoStorageBytes(repoId, String(claimed.repoOwner), claimed.reservedBytes);
    deletedObjects += await deleteUnrecordedSessionBlobs(
      repoId,
      claimed.unrecordedBlobs ?? [],
      storage
    );
  }

  return { releasedSessions, deletedObjects };
}

/**
 * Removes S3 objects under repos/<repoId>/objects/ that are neither recorded in RepoBlobModel
 * nor referenced by an unexpired active PushSession.
 */
export async function purgeOrphanRepositoryObjects(
  repoId: string,
  storage: StorageProvider = createStorageProviderFromEnv()
): Promise<{ deletedKeys: string[] }> {
  const prefix = buildRepoObjectsPrefix(repoId);
  const allKeys = await storage.listKeys(prefix);
  if (allKeys.length === 0) {
    return { deletedKeys: [] };
  }

  const now = new Date();
  const [recorded, activeSessions] = await Promise.all([
    RepoBlobModel.find({ repo: repoId }).select("hash").lean<Array<{ hash: string }>>(),
    PushSessionModel.find({
      repo: repoId,
      status: { $in: ["pending", "finalizing"] },
      expiresAt: { $gt: now },
    })
      .select("unrecordedBlobs.hash")
      .lean<Array<{ unrecordedBlobs?: Array<{ hash: string }> }>>(),
  ]);

  const referencedHashes = new Set(recorded.map((r) => r.hash));
  for (const s of activeSessions) {
    for (const b of s.unrecordedBlobs ?? []) {
      referencedHashes.add(b.hash);
    }
  }

  const orphanKeys = allKeys.filter((key) => {
    if (!BLOB_KEY_REGEX.test(key)) return false;
    const hash = key.slice(prefix.length);
    return !referencedHashes.has(hash);
  });

  if (orphanKeys.length > 0) {
    await mapWithConcurrency(orphanKeys, STORAGE_CONCURRENCY, async (key) => {
      await storage.delete(key);
    });
  }

  return { deletedKeys: orphanKeys };
}

async function releaseStalePendingSessions(
  repoId: string,
  actorId: string,
  branchName: string,
  storage: StorageProvider,
  retryPreservedHashes: ReadonlySet<string>
): Promise<void> {
  const now = new Date();
  const staleSessions = await PushSessionModel.find({
    status: "pending",
    $or: [{ expiresAt: { $lte: now } }, { repo: repoId, actor: actorId, branch: branchName }],
  })
    .select("_id repo repoOwner branch actor reservedBytes expiresAt unrecordedBlobs")
    .lean<
      Array<{
        _id: Types.ObjectId;
        repo: Types.ObjectId;
        repoOwner: Types.ObjectId;
        branch: string;
        actor: Types.ObjectId;
        reservedBytes: number;
        expiresAt: Date;
        unrecordedBlobs?: PushSessionBlobEntry[];
      }>
    >();

  for (const session of staleSessions) {
    const isSameBranchRetry =
      String(session.repo) === repoId &&
      String(session.actor) === actorId &&
      session.branch === branchName &&
      session.expiresAt > now;

    await releasePendingSessionDoc(
      session,
      storage,
      isSameBranchRetry ? retryPreservedHashes : undefined
    );
  }
}

function resolveBatchHead(
  verifiedCommits: readonly VerifiedCommitData[],
  explicitNewHead?: string
): string {
  if (explicitNewHead) {
    return explicitNewHead;
  }
  const referencedAsParent = new Set<string>();
  for (const commit of verifiedCommits) {
    for (const parent of commit.parents) {
      referencedAsParent.add(parent);
    }
  }
  const tips = verifiedCommits.filter((c) => !referencedAsParent.has(c.hash));
  if (tips.length === 1) {
    return tips[0]!.hash;
  }
  return verifiedCommits[verifiedCommits.length - 1]!.hash;
}

export async function initPush(params: {
  repo: RepositoryDocument;
  actorId: string;
  input: PushInitInput;
  storage?: StorageProvider;
}) {
  const storage = params.storage ?? createStorageProviderFromEnv();
  const branchName = validateBranchName(params.input.branch);
  const repoId = extractObjectId(params.repo._id);
  const repoOwnerId = extractObjectId(params.repo.owner);

  if (params.repo.visibility === "public") {
    await assertUserMayPublishPublicRepo(params.actorId);
  }

  if (params.input.commits.length > LIMITS.MAX_COMMITS_PER_PUSH) {
    throw ApiError.badRequest(
      "TOO_MANY_COMMITS",
      `At most ${LIMITS.MAX_COMMITS_PER_PUSH} commits may be pushed at once`
    );
  }

  await assertBranchReadyForPush(repoId, branchName, params.input.expectedOldHead);

  const verifiedCommits = params.input.commits.map(verifyAndNormalizeCommit);
  const batchHead = resolveBatchHead(verifiedCommits, params.input.newHead);

  await assertCommitGraphAndFastForward({
    repoId,
    verifiedCommits,
    expectedOldHead: params.input.expectedOldHead,
    targetHead: batchHead,
  });

  const declaredMap = collectDeclaredBlobSizes(verifiedCommits);
  const candidates = resolveCandidateBlobsForInit(declaredMap, params.input);

  const commitHashes = [...new Set(verifiedCommits.map((c) => c.hash))].sort();
  const manifestBlobs: PushSessionBlobEntry[] = [...declaredMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([hash, sizeBytes]) => ({ hash, sizeBytes }));

  const [knownCommitsSet, recordedBlobs] = await Promise.all([
    findKnownCommitHashes(repoId, commitHashes),
    manifestBlobs.length > 0
      ? RepoBlobModel.find({
          repo: repoId,
          hash: { $in: manifestBlobs.map((b) => b.hash) },
        })
          .select("hash sizeBytes")
          .lean<Array<{ hash: string; sizeBytes: number }>>()
      : Promise.resolve([]),
  ]);

  const recordedSet = new Set(recordedBlobs.map((b) => b.hash));
  const unrecordedManifestBlobs = manifestBlobs.filter((b) => !recordedSet.has(b.hash));
  const unrecordedHashSet = new Set(unrecordedManifestBlobs.map((b) => b.hash));

  // Reclaim expired sessions & superseded same-branch session before checking pending cap and S3 state
  await releaseStalePendingSessions(repoId, params.actorId, branchName, storage, unrecordedHashSet);

  // Enforce per-user cap on active unexpired pending push sessions
  const activePendingCount = await PushSessionModel.countDocuments({
    actor: params.actorId,
    status: "pending",
    expiresAt: { $gt: new Date() },
  });
  if (activePendingCount >= LIMITS.MAX_PENDING_PUSH_SESSIONS_PER_USER) {
    throw new ApiError(
      429,
      "TOO_MANY_PENDING_PUSHES",
      `At most ${LIMITS.MAX_PENDING_PUSH_SESSIONS_PER_USER} active pending push sessions are allowed per user`
    );
  }

  const unrecordedCandidates = candidates.filter((c) => !recordedSet.has(c.hash));
  const headChecks = await withStorageGuard(() =>
    mapWithConcurrency(unrecordedCandidates, STORAGE_CONCURRENCY, async (blob) => {
      const key = buildBlobObjectKey(repoId, blob.hash);
      const existingHead = await storage.head(key);
      return { blob, key, existingHead };
    })
  );

  const requiresPutChecksumHeader = storage.enforcesUploadChecksumOnPut !== false;
  const expectedChecksumMatches = (
    hash: string,
    declaredSize: number,
    head: { sizeBytes: number; checksumSha256?: string } | null
  ) =>
    head !== null &&
    head.sizeBytes === declaredSize &&
    (!requiresPutChecksumHeader || head.checksumSha256 === sha256HexToBase64(hash));

  const missingEntries = headChecks.filter(
    ({ blob, existingHead }) => !expectedChecksumMatches(blob.hash, blob.size, existingHead)
  );

  const reservedBytes = unrecordedManifestBlobs.reduce((sum, b) => sum + b.sizeBytes, 0);
  await reserveStorageQuotaAtomic({
    repoId,
    userId: repoOwnerId,
    additionalBytes: reservedBytes,
  });

  const urlTtlSeconds = Math.min(
    LIMITS.PRESIGNED_URL_TTL_SECONDS,
    storage.maxPresignedUrlTtlSeconds ?? LIMITS.PRESIGNED_URL_TTL_SECONDS
  );

  let missingBlobs: PresignedUploadTarget[];
  try {
    missingBlobs = await withStorageGuard(() =>
      mapWithConcurrency(missingEntries, STORAGE_CONCURRENCY, async ({ blob, key }) => {
        const checksumBase64 = sha256HexToBase64(blob.hash);
        const putUrl = await storage.getPresignedPutUrl(key, {
          expiresInSeconds: urlTtlSeconds,
          contentType: "application/octet-stream",
          contentLength: blob.size,
          ...(requiresPutChecksumHeader ? { checksumSha256Base64: checksumBase64 } : {}),
        });
        const requiredHeaders = storage.getRequiredPutHeaders
          ? storage.getRequiredPutHeaders({
              contentType: "application/octet-stream",
              checksumSha256Base64: checksumBase64,
            })
          : {
              "Content-Type": "application/octet-stream",
              "x-amz-checksum-sha256": checksumBase64,
            };
        return {
          hash: blob.hash,
          size: blob.size,
          putUrl,
          expiresInSeconds: urlTtlSeconds,
          requiredHeaders,
        };
      })
    );
  } catch (err) {
    await releaseRepoStorageBytes(repoId, repoOwnerId, reservedBytes);
    throw err;
  }

  const session = await PushSessionModel.create({
    repo: repoId,
    repoOwner: repoOwnerId,
    actor: params.actorId,
    branch: branchName,
    expectedOldHead: params.input.expectedOldHead,
    newHead: batchHead,
    commitHashes,
    manifestBlobs,
    unrecordedBlobs: unrecordedManifestBlobs,
    missingBlobs: missingEntries.map(({ blob }) => ({
      hash: blob.hash,
      sizeBytes: blob.size,
    })),
    reservedBytes,
    status: "pending",
    expiresAt: new Date(Date.now() + LIMITS.PRESIGNED_URL_TTL_SECONDS * 1000),
  });

  return {
    pushId: String(session._id),
    branch: branchName,
    expectedOldHead: params.input.expectedOldHead,
    knownCommits: [...knownCommitsSet],
    reservedBytes,
    missingBlobs,
  };
}

function assertSessionManifestMatches(params: {
  session: {
    branch: string;
    expectedOldHead: string | null;
    newHead: string;
    commitHashes?: string[];
    manifestBlobs?: PushSessionBlobEntry[];
  };
  branchName: string;
  expectedOldHead: string | null;
  newHead: string;
  verifiedCommits: readonly VerifiedCommitData[];
  declaredMap: Map<string, number>;
}): void {
  if (
    params.session.branch !== params.branchName ||
    params.session.expectedOldHead !== params.expectedOldHead ||
    params.session.newHead !== params.newHead
  ) {
    throw ApiError.badRequest(
      "SESSION_MANIFEST_MISMATCH",
      "Finalize branch or head targets do not match initialized push session"
    );
  }

  const submittedCommitHashes = [...new Set(params.verifiedCommits.map((c) => c.hash))].sort();
  const sessionCommitHashes = [...(params.session.commitHashes ?? [])].sort();
  if (
    submittedCommitHashes.length !== sessionCommitHashes.length ||
    submittedCommitHashes.some((h, i) => h !== sessionCommitHashes[i])
  ) {
    throw ApiError.badRequest(
      "SESSION_MANIFEST_MISMATCH",
      "Finalize commits do not match initialized push session manifest"
    );
  }

  const submittedBlobs = [...params.declaredMap.entries()].sort(([a], [b]) => a.localeCompare(b));
  const sessionBlobs = [...(params.session.manifestBlobs ?? [])].sort((a, b) =>
    a.hash.localeCompare(b.hash)
  );

  if (
    submittedBlobs.length !== sessionBlobs.length ||
    submittedBlobs.some(
      ([hash, size], i) => hash !== sessionBlobs[i]!.hash || size !== sessionBlobs[i]!.sizeBytes
    )
  ) {
    throw ApiError.badRequest(
      "SESSION_MANIFEST_MISMATCH",
      "Finalize blobs do not match initialized push session manifest"
    );
  }
}

let blobOversizeRejectionsTotal = 0;

export function getBlobOversizeRejectionCount(): number {
  return blobOversizeRejectionsTotal;
}

function recordOversizeBlobRejection(params: {
  repoId: string;
  hash: string;
  declaredSize: number;
  actualSize: number;
}): void {
  blobOversizeRejectionsTotal += 1;
  logger.warn(
    {
      event: "storage.blob_oversize_rejected",
      metric: "reposphere_blob_oversize_rejections_total",
      count: blobOversizeRejectionsTotal,
      repoId: params.repoId,
      hash: params.hash,
      declaredSize: params.declaredSize,
      actualSize: params.actualSize,
    },
    "Rejected uploaded blob exceeding declared size"
  );
}

async function verifyStreamedBlobIntegrity(params: {
  storage: StorageProvider;
  repoId: string;
  key: string;
  expectedHash: string;
  declaredSize: number;
}): Promise<number> {
  const { storage, repoId, key, expectedHash, declaredSize } = params;
  const maxAllowedBytes = Math.min(declaredSize, LIMITS.MAX_FILE_SIZE_BYTES);
  const hasher = crypto.createHash("sha256");
  let streamedBytes = 0;

  if (storage.getStream) {
    const stream = await storage.getStream(key);
    if (!stream) {
      throw ApiError.badRequest(
        "BLOB_MISSING",
        `Referenced blob ${expectedHash} has not been uploaded to object storage`
      );
    }

    try {
      for await (const rawChunk of stream as AsyncIterable<Buffer | Uint8Array | string>) {
        const chunk = Buffer.isBuffer(rawChunk)
          ? rawChunk
          : typeof rawChunk === "string"
            ? Buffer.from(rawChunk, "utf8")
            : Buffer.from(rawChunk);
        streamedBytes += chunk.byteLength;
        if (streamedBytes > LIMITS.MAX_FILE_SIZE_BYTES) {
          recordOversizeBlobRejection({
            repoId,
            hash: expectedHash,
            declaredSize,
            actualSize: streamedBytes,
          });
          throw ApiError.badRequest(
            "FILE_TOO_LARGE",
            `Uploaded blob ${expectedHash} exceeds max file size (${LIMITS.MAX_FILE_SIZE_BYTES} bytes)`
          );
        }
        if (streamedBytes > maxAllowedBytes) {
          recordOversizeBlobRejection({
            repoId,
            hash: expectedHash,
            declaredSize,
            actualSize: streamedBytes,
          });
          throw ApiError.badRequest(
            "BLOB_SIZE_MISMATCH",
            `Uploaded blob ${expectedHash} size exceeds declared size (${declaredSize})`
          );
        }
        hasher.update(chunk);
      }
    } finally {
      const destroyable = stream as { destroy?: () => void };
      if (typeof destroyable.destroy === "function") {
        destroyable.destroy();
      }
    }
  } else {
    const buf = await storage.get(key);
    if (!buf) {
      throw ApiError.badRequest(
        "BLOB_MISSING",
        `Referenced blob ${expectedHash} has not been uploaded to object storage`
      );
    }
    streamedBytes = buf.byteLength;
    if (streamedBytes > LIMITS.MAX_FILE_SIZE_BYTES) {
      recordOversizeBlobRejection({
        repoId,
        hash: expectedHash,
        declaredSize,
        actualSize: streamedBytes,
      });
      throw ApiError.badRequest(
        "FILE_TOO_LARGE",
        `Uploaded blob ${expectedHash} exceeds max file size (${LIMITS.MAX_FILE_SIZE_BYTES} bytes)`
      );
    }
    if (streamedBytes !== declaredSize) {
      if (streamedBytes > declaredSize) {
        recordOversizeBlobRejection({
          repoId,
          hash: expectedHash,
          declaredSize,
          actualSize: streamedBytes,
        });
      }
      throw ApiError.badRequest(
        "BLOB_SIZE_MISMATCH",
        `Uploaded blob ${expectedHash} size (${streamedBytes}) does not match declared size (${declaredSize})`
      );
    }
    hasher.update(buf);
  }

  if (streamedBytes !== declaredSize) {
    throw ApiError.badRequest(
      "BLOB_SIZE_MISMATCH",
      `Uploaded blob ${expectedHash} size (${streamedBytes}) does not match declared size (${declaredSize})`
    );
  }

  const computedHash = hasher.digest("hex");
  if (computedHash !== expectedHash) {
    throw ApiError.badRequest(
      "BLOB_CHECKSUM_MISMATCH",
      `Uploaded blob ${expectedHash} SHA-256 checksum verification failed`
    );
  }

  return streamedBytes;
}

export async function finalizePush(params: {
  repo: RepositoryDocument;
  actorId: string;
  input: PushFinalizeInput;
  meta?: SessionMeta;
  storage?: StorageProvider;
}): Promise<PushFinalizeResult> {
  const storage = params.storage ?? createStorageProviderFromEnv();
  const branchName = validateBranchName(params.input.branch);
  const repoId = extractObjectId(params.repo._id);
  const repoOwnerId = extractObjectId(params.repo.owner);

  if (params.repo.visibility === "public") {
    await assertUserMayPublishPublicRepo(params.actorId);
  }

  if (params.input.commits.length > LIMITS.MAX_COMMITS_PER_PUSH) {
    throw ApiError.badRequest(
      "TOO_MANY_COMMITS",
      `At most ${LIMITS.MAX_COMMITS_PER_PUSH} commits may be pushed at once`
    );
  }

  const session = await PushSessionModel.findById(params.input.pushId).lean<{
    _id: Types.ObjectId;
    repo: Types.ObjectId;
    repoOwner: Types.ObjectId;
    actor: Types.ObjectId;
    branch: string;
    expectedOldHead: string | null;
    newHead: string;
    commitHashes?: string[];
    manifestBlobs?: PushSessionBlobEntry[];
    unrecordedBlobs?: PushSessionBlobEntry[];
    reservedBytes: number;
    status: "pending" | "finalizing" | "finalized" | "released";
    finalizedResult?: PushFinalizeResult | null;
    expiresAt: Date;
  } | null>();

  if (!session || String(session.repo) !== repoId || String(session.actor) !== params.actorId) {
    throw ApiError.notFound("Push session not found", "PUSH_SESSION_NOT_FOUND");
  }

  const verifiedCommits = params.input.commits.map(verifyAndNormalizeCommit);
  const declaredMap = collectDeclaredBlobSizes(verifiedCommits);

  assertSessionManifestMatches({
    session,
    branchName,
    expectedOldHead: params.input.expectedOldHead,
    newHead: params.input.newHead,
    verifiedCommits,
    declaredMap,
  });

  if (session.status === "finalized" && session.finalizedResult) {
    return {
      branch: session.finalizedResult.branch,
      head: session.finalizedResult.head,
      commitsCount: session.finalizedResult.commitsCount,
      addedBytes: session.finalizedResult.addedBytes,
    };
  }

  if (session.status === "finalizing") {
    throw ApiError.conflict(
      "Push session is currently finalizing; retry shortly",
      "PUSH_FINALIZE_IN_PROGRESS"
    );
  }

  if (session.status === "released") {
    throw ApiError.conflict(
      "Push session was superseded by a newer push on this branch or expired; run push/init again",
      "PUSH_SESSION_EXPIRED"
    );
  }

  if (session.expiresAt <= new Date()) {
    await releasePendingSessionDoc(session, storage);
    throw ApiError.conflict("Push session expired; run push/init again", "PUSH_SESSION_EXPIRED");
  }

  const claimed = await PushSessionModel.findOneAndUpdate(
    { _id: session._id, status: "pending" },
    { $set: { status: "finalizing" } },
    { returnDocument: "before" }
  )
    .select("reservedBytes unrecordedBlobs")
    .lean<{ reservedBytes: number; unrecordedBlobs?: PushSessionBlobEntry[] } | null>();

  if (!claimed) {
    const refreshed = await PushSessionModel.findById(session._id)
      .select("status finalizedResult")
      .lean<{
        status: string;
        finalizedResult?: PushFinalizeResult | null;
      } | null>();
    if (refreshed?.status === "finalized" && refreshed.finalizedResult) {
      return {
        branch: refreshed.finalizedResult.branch,
        head: refreshed.finalizedResult.head,
        commitsCount: refreshed.finalizedResult.commitsCount,
        addedBytes: refreshed.finalizedResult.addedBytes,
      };
    }
    throw ApiError.conflict(
      "Push session state changed concurrently; retry push/init",
      "PUSH_SESSION_EXPIRED"
    );
  }

  const initialReserved = claimed.reservedBytes ?? 0;
  const sessionUnrecorded = claimed.unrecordedBlobs ?? [];

  const releaseUncommittedSession = async (cleanupBlobs = true) => {
    if (initialReserved > 0) {
      await releaseRepoStorageBytes(repoId, repoOwnerId, initialReserved);
    }
    await PushSessionModel.updateOne(
      { _id: session._id },
      { $set: { status: "released", finalizedAt: null } }
    );
    if (cleanupBlobs) {
      await deleteUnrecordedSessionBlobs(repoId, sessionUnrecorded, storage);
    }
  };

  try {
    await assertBranchReadyForPush(repoId, branchName, params.input.expectedOldHead);
    await assertCommitGraphAndFastForward({
      repoId,
      verifiedCommits,
      expectedOldHead: params.input.expectedOldHead,
      targetHead: params.input.newHead,
    });
  } catch (err) {
    await releaseUncommittedSession(true);
    throw err;
  }

  const allHashes = [...declaredMap.keys()];
  const alreadyRecorded =
    allHashes.length > 0
      ? await RepoBlobModel.find({
          repo: repoId,
          hash: { $in: allHashes },
        })
          .select("hash sizeBytes")
          .lean<Array<{ hash: string; sizeBytes: number }>>()
      : [];
  const recordedSet = new Set(alreadyRecorded.map((b) => b.hash));
  const unrecordedHashes = allHashes.filter((h) => !recordedSet.has(h));

  let verifiedBlobs: Array<{ hash: string; sizeBytes: number }>;
  try {
    verifiedBlobs = await withStorageGuard(() =>
      mapWithConcurrency(unrecordedHashes, STORAGE_CONCURRENCY, async (hash) => {
        const declaredSize = declaredMap.get(hash)!;
        const key = buildBlobObjectKey(repoId, hash);
        const head = await storage.head(key);
        if (!head) {
          throw ApiError.badRequest(
            "BLOB_MISSING",
            `Referenced blob ${hash} has not been uploaded to object storage`
          );
        }
        if (head.sizeBytes > LIMITS.MAX_FILE_SIZE_BYTES) {
          recordOversizeBlobRejection({
            repoId,
            hash,
            declaredSize,
            actualSize: head.sizeBytes,
          });
          await storage.delete(key).catch(() => undefined);
          throw ApiError.badRequest(
            "FILE_TOO_LARGE",
            `Uploaded blob ${hash} exceeds max file size (${LIMITS.MAX_FILE_SIZE_BYTES} bytes)`
          );
        }
        if (head.sizeBytes !== declaredSize) {
          if (head.sizeBytes > declaredSize) {
            recordOversizeBlobRejection({
              repoId,
              hash,
              declaredSize,
              actualSize: head.sizeBytes,
            });
          }
          await storage.delete(key).catch(() => undefined);
          throw ApiError.badRequest(
            "BLOB_SIZE_MISMATCH",
            `Uploaded blob ${hash} size (${head.sizeBytes}) does not match declared size (${declaredSize})`
          );
        }

        const expectedChecksumBase64 = sha256HexToBase64(hash);
        if (storage.enforcesUploadChecksumOnPut !== false && head.checksumSha256) {
          if (head.checksumSha256 !== expectedChecksumBase64) {
            await storage.delete(key).catch(() => undefined);
            throw ApiError.badRequest(
              "BLOB_CHECKSUM_MISMATCH",
              `Uploaded blob ${hash} SHA-256 checksum verification failed`
            );
          }
          return { hash, sizeBytes: head.sizeBytes };
        }

        // Providers without a native SHA-256 PUT checksum header (e.g., Azure Blob Storage)
        // must be streamed back at finalize to verify SHA-256 and exact length cleanly.
        if (storage.enforcesUploadChecksumOnPut === false) {
          try {
            const verifiedSize = await verifyStreamedBlobIntegrity({
              storage,
              repoId,
              key,
              expectedHash: hash,
              declaredSize,
            });
            return { hash, sizeBytes: verifiedSize };
          } catch (err) {
            await storage.delete(key).catch(() => undefined);
            throw err;
          }
        }

        if (head.checksumSha256 !== expectedChecksumBase64) {
          await storage.delete(key).catch(() => undefined);
          throw ApiError.badRequest(
            "BLOB_CHECKSUM_MISMATCH",
            `Uploaded blob ${hash} SHA-256 checksum verification failed`
          );
        }

        return { hash, sizeBytes: head.sizeBytes };
      })
    );
  } catch (err) {
    await releaseUncommittedSession(true);
    throw err;
  }

  const verifiedTotalBytes = verifiedBlobs.reduce((sum, b) => sum + b.sizeBytes, 0);
  const delta = verifiedTotalBytes - initialReserved;
  if (delta > 0) {
    try {
      await reserveStorageQuotaAtomic({
        repoId,
        userId: repoOwnerId,
        additionalBytes: delta,
      });
    } catch (err) {
      await releaseUncommittedSession(true);
      throw err;
    }
  } else if (delta < 0) {
    await releaseRepoStorageBytes(repoId, repoOwnerId, -delta);
  }

  const newlyInsertedHashes: string[] = [];
  let dupSkippedBytes = 0;

  for (const blob of verifiedBlobs) {
    const res = await RepoBlobModel.findOneAndUpdate(
      { repo: repoId, hash: blob.hash },
      { $setOnInsert: { repo: repoId, hash: blob.hash, sizeBytes: blob.sizeBytes } },
      { upsert: true, returnDocument: "after", includeResultMetadata: true }
    );
    if (res.lastErrorObject?.updatedExisting) {
      dupSkippedBytes += blob.sizeBytes;
    } else {
      newlyInsertedHashes.push(blob.hash);
    }
  }

  if (dupSkippedBytes > 0) {
    await releaseRepoStorageBytes(repoId, repoOwnerId, dupSkippedBytes);
  }

  const accountedBytes = verifiedTotalBytes - dupSkippedBytes;

  const { insertedCount } = await insertCommitsIdempotently(
    repoId,
    params.input.commits,
    params.actorId
  );

  let updatedBranch;
  try {
    updatedBranch = await updateBranchHeadOptimistic({
      repoId,
      name: branchName,
      expectedOldHead: params.input.expectedOldHead,
      newHead: params.input.newHead,
    });
  } catch (err) {
    if (newlyInsertedHashes.length > 0) {
      await RepoBlobModel.deleteMany({
        repo: repoId,
        hash: { $in: newlyInsertedHashes },
      });
    }
    if (accountedBytes > 0) {
      await releaseRepoStorageBytes(repoId, repoOwnerId, accountedBytes);
    }
    await PushSessionModel.updateOne(
      { _id: session._id },
      { $set: { status: "released", finalizedAt: null } }
    );
    await deleteUnrecordedSessionBlobs(repoId, sessionUnrecorded, storage);
    throw err;
  }

  const receivedAt = new Date();
  await recordDailyPushActivity({
    userId: params.actorId,
    visibility: params.repo.visibility,
    commitsCount: insertedCount,
    receivedAt,
  });

  const result: PushFinalizeResult = {
    branch: updatedBranch.name,
    head: updatedBranch.head,
    commitsCount: verifiedCommits.length,
    addedBytes: accountedBytes,
  };

  await PushSessionModel.updateOne(
    { _id: session._id },
    {
      $set: {
        status: "finalized",
        finalizedAt: receivedAt,
        finalizedResult: result,
      },
    }
  );

  await recordAuditLog({
    actor: params.actorId,
    action: "repo.pushed",
    target: `${repoId}:${branchName}`,
    ip: params.meta?.ip,
    userAgent: params.meta?.userAgent,
  });

  return result;
}

function collectReachableAncestors(
  startHash: string | null,
  commitsByHash: Map<string, PullCommitDto>
): Set<string> {
  const ancestors = new Set<string>();
  if (!startHash || !commitsByHash.has(startHash)) {
    return ancestors;
  }

  const stack: string[] = [startHash];
  while (stack.length > 0) {
    const hash = stack.pop()!;
    if (ancestors.has(hash)) continue;
    ancestors.add(hash);

    const commit = commitsByHash.get(hash);
    if (commit) {
      for (const parent of commit.parents) {
        if (!ancestors.has(parent)) {
          stack.push(parent);
        }
      }
    }
  }

  return ancestors;
}

function sortCommitsTopologically(
  targetHead: string,
  excludedAncestors: Set<string>,
  commitsByHash: Map<string, PullCommitDto>
): PullCommitDto[] {
  const ordered: PullCommitDto[] = [];
  const state = new Map<string, "visiting" | "visited">();
  const stack: Array<{ hash: string; expanded: boolean }> = [{ hash: targetHead, expanded: false }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (excludedAncestors.has(frame.hash)) continue;

    const currentState = state.get(frame.hash);
    if (currentState === "visited") continue;

    const commit = commitsByHash.get(frame.hash);
    if (!commit) continue;

    if (frame.expanded) {
      state.set(frame.hash, "visited");
      ordered.push(commit);
      continue;
    }

    if (currentState === "visiting") {
      state.set(frame.hash, "visited");
      ordered.push(commit);
      continue;
    }

    state.set(frame.hash, "visiting");
    stack.push({ hash: frame.hash, expanded: true });

    for (let i = commit.parents.length - 1; i >= 0; i--) {
      const parentHash = commit.parents[i]!;
      if (!excludedAncestors.has(parentHash) && state.get(parentHash) !== "visited") {
        stack.push({ hash: parentHash, expanded: false });
      }
    }
  }

  return ordered;
}

export async function planPull(params: {
  repo: RepositoryDocument;
  branch?: string;
  have?: string | null;
}) {
  const repoId = extractObjectId(params.repo._id);
  const branchName = validateBranchName(params.branch ?? params.repo.defaultBranch);
  const branch = await findRepoBranch(repoId, branchName);

  if (!branch) {
    if (branchName === params.repo.defaultBranch) {
      return {
        branch: branchName,
        head: null,
        commits: [],
        blobHashes: [],
      };
    }
    throw ApiError.notFound(`Branch '${branchName}' not found`, "BRANCH_NOT_FOUND");
  }

  const normalizedHave = params.have && params.have !== "null" ? params.have : null;

  if (normalizedHave === branch.head) {
    return {
      branch: branch.name,
      head: branch.head,
      commits: [],
      blobHashes: [],
    };
  }

  const allCommits = await CommitModel.find({ repo: repoId })
    .select("hash parents treeHash tree author message committedAt")
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .lean<PullCommitDto[]>();

  const commitsByHash = new Map<string, PullCommitDto>();
  for (const doc of allCommits) {
    commitsByHash.set(doc.hash, {
      hash: doc.hash,
      parents: doc.parents,
      treeHash: doc.treeHash,
      tree: doc.tree,
      author: {
        name: doc.author.name,
        email: doc.author.email,
        timestampSeconds: doc.author.timestampSeconds,
      },
      message: doc.message,
      committedAt: doc.committedAt,
    });
  }

  const haveAncestors = collectReachableAncestors(normalizedHave, commitsByHash);
  const orderedCommits = sortCommitsTopologically(branch.head, haveAncestors, commitsByHash);

  const blobHashesSet = new Set<string>();
  for (const commit of orderedCommits) {
    for (const entry of commit.tree) {
      blobHashesSet.add(entry.blob);
    }
  }

  return {
    branch: branch.name,
    head: branch.head,
    commits: orderedCommits,
    blobHashes: [...blobHashesSet],
  };
}

export async function getBlobDownloadUrls(params: {
  repo: RepositoryDocument;
  hashes: readonly string[];
  storage?: StorageProvider;
}) {
  const repoId = extractObjectId(params.repo._id);
  const storage = params.storage ?? createStorageProviderFromEnv();
  const uniqueHashes = [...new Set(params.hashes)];

  if (uniqueHashes.length === 0) {
    throw ApiError.badRequest("NO_HASHES", "At least one blob hash is required");
  }
  if (uniqueHashes.length > LIMITS.MAX_BLOBS_PER_PRESIGN_CALL) {
    throw ApiError.badRequest(
      "TOO_MANY_BLOBS",
      `At most ${LIMITS.MAX_BLOBS_PER_PRESIGN_CALL} blob hashes may be requested at once`
    );
  }

  const repoBlobs = await RepoBlobModel.find({
    repo: repoId,
    hash: { $in: uniqueHashes },
  })
    .select("hash sizeBytes")
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .lean<Array<{ hash: string; sizeBytes: number }>>();

  const blobMap = new Map(repoBlobs.map((b) => [b.hash, b.sizeBytes]));
  for (const hash of uniqueHashes) {
    if (!blobMap.has(hash)) {
      throw ApiError.notFound(`Blob ${hash} was not found in repository`, "BLOB_NOT_FOUND");
    }
  }

  const urlTtlSeconds = Math.min(
    LIMITS.PRESIGNED_URL_TTL_SECONDS,
    storage.maxPresignedUrlTtlSeconds ?? LIMITS.PRESIGNED_URL_TTL_SECONDS
  );

  const urls = await withStorageGuard(() =>
    mapWithConcurrency(uniqueHashes, STORAGE_CONCURRENCY, async (hash) => {
      const key = buildBlobObjectKey(repoId, hash);
      const getUrl = await storage.getPresignedGetUrl(key, {
        expiresInSeconds: urlTtlSeconds,
      });
      return {
        hash,
        sizeBytes: blobMap.get(hash)!,
        getUrl,
        expiresInSeconds: urlTtlSeconds,
      };
    })
  );

  return { urls };
}
