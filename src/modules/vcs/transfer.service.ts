import type { Types } from "mongoose";
import { CommitModel } from "../../db/models/Commit";
import { PushSessionModel, type PushSessionDocument } from "../../db/models/PushSession";
import { RepoBlobModel } from "../../db/models/RepoBlob";
import type { RepositoryDocument } from "../../db/models/Repository";
import { LIMITS } from "../../config/constants";
import {
  buildBlobObjectKey,
  createStorageProviderFromEnv,
  sha256HexToBase64,
  type StorageProvider,
} from "../../services/storage";
import { ApiError } from "../../utils/apiError";
import { recordAuditLog } from "../audit/audit.service";
import type { SessionMeta } from "../auth/auth.service";
import {
  assertUserMayPublishPublicRepo,
  extractObjectId,
} from "../repos/repos.service";
import {
  releaseRepoStorageBytes,
  reserveStorageQuotaAtomic,
} from "../storage/quota.service";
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
  commits: CommitPayloadInput[];
  blobs?: Array<{ hash: string; size: number }>;
  blobHashes?: string[];
}

export interface PushFinalizeInput {
  pushId?: string;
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
  requiredHeaders: {
    "Content-Type": string;
    "x-amz-checksum-sha256": string;
  };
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

  // Ensure every external parent commit referenced by the pushed commits already exists in DB
  const externalParentHashes = new Set<string>();
  for (const commit of params.verifiedCommits) {
    for (const parentHash of commit.parents) {
      if (!commitsByHash.has(parentHash)) {
        externalParentHashes.add(parentHash);
      }
    }
  }

  if (externalParentHashes.size > 0) {
    const knownExternal = await findKnownCommitHashes(params.repoId, [
      ...externalParentHashes,
    ]);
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

  // Verify expectedOldHead is reachable as an ancestor of targetHead (prevents forged unrelated branches)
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

async function releaseSessionReservationIfPending(
  session: Pick<PushSessionDocument, "_id" | "repo" | "repoOwner" | "reservedBytes">
): Promise<boolean> {
  const claimed = await PushSessionModel.findOneAndUpdate(
    { _id: session._id, status: "pending" },
    { $set: { status: "released" } },
    { returnDocument: "before" }
  )
    .select("repo repoOwner reservedBytes")
    .lean<{ repo: unknown; repoOwner: unknown; reservedBytes: number } | null>();

  if (!claimed) {
    return false;
  }

  await releaseRepoStorageBytes(
    String(claimed.repo),
    String(claimed.repoOwner),
    claimed.reservedBytes
  );
  return true;
}

async function releaseStalePendingSessions(
  repoId: string,
  actorId: string,
  branchName: string
): Promise<void> {
  const now = new Date();
  const staleSessions = await PushSessionModel.find({
    repo: repoId,
    status: "pending",
    $or: [{ expiresAt: { $lte: now } }, { actor: actorId, branch: branchName }],
  })
    .select("_id repo repoOwner reservedBytes")
    .lean<Array<{ _id: unknown; repo: unknown; repoOwner: unknown; reservedBytes: number }>>();

  for (const session of staleSessions) {
    await releaseSessionReservationIfPending(session as PushSessionDocument);
  }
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
  const batchHead = verifiedCommits[verifiedCommits.length - 1]!.hash;

  await assertCommitGraphAndFastForward({
    repoId,
    verifiedCommits,
    expectedOldHead: params.input.expectedOldHead,
    targetHead: batchHead,
  });

  const declaredMap = collectDeclaredBlobSizes(verifiedCommits);
  const candidates = resolveCandidateBlobsForInit(declaredMap, params.input);

  // Determine which commits and blobs are already recorded in this repository
  const commitHashes = verifiedCommits.map((c) => c.hash);
  const [knownCommitsSet, recordedBlobs] = await Promise.all([
    findKnownCommitHashes(repoId, commitHashes),
    candidates.length > 0
      ? RepoBlobModel.find({
          repo: repoId,
          hash: { $in: candidates.map((c) => c.hash) },
        })
          .select("hash sizeBytes")
          .lean<Array<{ hash: string; sizeBytes: number }>>()
      : Promise.resolve([]),
  ]);

  const recordedSet = new Set(recordedBlobs.map((b) => b.hash));
  const unrecordedCandidates = candidates.filter((c) => !recordedSet.has(c.hash));

  // Check whether any unrecorded blob is already present in MinIO/S3 (partial-upload retry)
  const headChecks = await withStorageGuard(() =>
    mapWithConcurrency(unrecordedCandidates, STORAGE_CONCURRENCY, async (blob) => {
      const key = buildBlobObjectKey(repoId, blob.hash);
      const existingHead = await storage.head(key);
      return { blob, key, existingHead };
    })
  );

  // Also check any remaining tree blobs not yet in RepoBlobModel if caller sent an explicit subset
  const unrecordedTreeTotalBytes = [...declaredMap.entries()]
    .filter(([hash]) => !recordedSet.has(hash))
    .reduce((sum, [, size]) => sum + size, 0);

  const missingEntries = headChecks.filter(
    ({ blob, existingHead }) =>
      existingHead === null || existingHead.sizeBytes !== blob.size
  );

  // Release any expired sessions or superseded pending session by this user on the same branch
  await releaseStalePendingSessions(repoId, params.actorId, branchName);

  // Reserve quota for all unrecorded blobs in this push (never double-counting RepoBlob rows)
  const reservedBytes = unrecordedTreeTotalBytes;
  await reserveStorageQuotaAtomic({
    repoId,
    userId: repoOwnerId,
    additionalBytes: reservedBytes,
  });

  let missingBlobs: PresignedUploadTarget[];
  try {
    missingBlobs = await withStorageGuard(() =>
      mapWithConcurrency(missingEntries, STORAGE_CONCURRENCY, async ({ blob, key }) => {
        const checksumBase64 = sha256HexToBase64(blob.hash);
        const putUrl = await storage.getPresignedPutUrl(key, {
          expiresInSeconds: LIMITS.PRESIGNED_URL_TTL_SECONDS,
          contentType: "application/octet-stream",
          contentLength: blob.size,
          checksumSha256Base64: checksumBase64,
        });
        return {
          hash: blob.hash,
          size: blob.size,
          putUrl,
          expiresInSeconds: LIMITS.PRESIGNED_URL_TTL_SECONDS,
          requiredHeaders: {
            "Content-Type": "application/octet-stream",
            "x-amz-checksum-sha256": checksumBase64,
          },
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

export async function finalizePush(params: {
  repo: RepositoryDocument;
  actorId: string;
  input: PushFinalizeInput;
  meta?: SessionMeta;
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

  // Locate and claim any matching pending PushSession reservation
  let claimedSession: {
    _id: Types.ObjectId;
    reservedBytes: number;
    expiresAt: Date;
  } | null = null;

  if (params.input.pushId) {
    const claimed = await PushSessionModel.findOneAndUpdate(
      {
        _id: params.input.pushId,
        repo: repoId,
        actor: params.actorId,
        status: "pending",
      },
      { $set: { status: "finalized", finalizedAt: new Date() } },
      { returnDocument: "before" }
    )
      .select("_id reservedBytes expiresAt")
      .lean<{ _id: Types.ObjectId; reservedBytes: number; expiresAt: Date } | null>();

    if (claimed) {
      if (claimed.expiresAt <= new Date()) {
        await releaseRepoStorageBytes(repoId, repoOwnerId, claimed.reservedBytes);
        await PushSessionModel.updateOne(
          { _id: claimed._id },
          { $set: { status: "released", finalizedAt: null } }
        );
      } else {
        claimedSession = claimed;
      }
    }
  } else {
    const claimed = await PushSessionModel.findOneAndUpdate(
      {
        repo: repoId,
        actor: params.actorId,
        branch: branchName,
        newHead: params.input.newHead,
        status: "pending",
        expiresAt: { $gt: new Date() },
      },
      { $set: { status: "finalized", finalizedAt: new Date() } },
      { sort: { createdAt: -1 }, returnDocument: "before" }
    )
      .select("_id reservedBytes expiresAt")
      .lean<{ _id: Types.ObjectId; reservedBytes: number; expiresAt: Date } | null>();
    if (claimed) {
      claimedSession = claimed;
    }
  }

  const initialReserved = claimedSession?.reservedBytes ?? 0;

  const releaseUncommittedReservation = async () => {
    if (initialReserved > 0) {
      await releaseRepoStorageBytes(repoId, repoOwnerId, initialReserved);
    }
    if (claimedSession) {
      await PushSessionModel.updateOne(
        { _id: claimedSession._id },
        { $set: { status: "released", finalizedAt: null } }
      );
    }
  };

  let verifiedCommits: VerifiedCommitData[];
  let declaredMap: Map<string, number>;
  try {
    await assertBranchReadyForPush(repoId, branchName, params.input.expectedOldHead);

    verifiedCommits = params.input.commits.map(verifyAndNormalizeCommit);
    await assertCommitGraphAndFastForward({
      repoId,
      verifiedCommits,
      expectedOldHead: params.input.expectedOldHead,
      targetHead: params.input.newHead,
    });

    declaredMap = collectDeclaredBlobSizes(verifiedCommits);
  } catch (err) {
    await releaseUncommittedReservation();
    throw err;
  }

  // Verify every blob NOT yet recorded in RepoBlobModel exists in object storage with matching size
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
        const head = await storage.head(buildBlobObjectKey(repoId, hash));
        if (!head) {
          throw ApiError.badRequest(
            "BLOB_MISSING",
            `Referenced blob ${hash} has not been uploaded to object storage`
          );
        }
        if (head.sizeBytes > LIMITS.MAX_FILE_SIZE_BYTES) {
          throw ApiError.badRequest(
            "FILE_TOO_LARGE",
            `Uploaded blob ${hash} exceeds max file size (${LIMITS.MAX_FILE_SIZE_BYTES} bytes)`
          );
        }
        if (head.sizeBytes !== declaredSize) {
          throw ApiError.badRequest(
            "BLOB_SIZE_MISMATCH",
            `Uploaded blob ${hash} size (${head.sizeBytes}) does not match declared size (${declaredSize})`
          );
        }
        return { hash, sizeBytes: head.sizeBytes };
      })
    );
  } catch (err) {
    await releaseUncommittedReservation();
    throw err;
  }

  // Reconcile quota reservation cleanly before recording RepoBlobs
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
      await releaseUncommittedReservation();
      throw err;
    }
  } else if (delta < 0) {
    await releaseRepoStorageBytes(repoId, repoOwnerId, -delta);
  }

  // Record RepoBlob entries atomically and track only newly inserted entries for rollback safety on 409
  const newlyInsertedHashes: string[] = [];
  let dupSkippedBytes = 0;

  for (const blob of verifiedBlobs) {
    const res = await RepoBlobModel.findOneAndUpdate(
      { repo: repoId, hash: blob.hash },
      { $setOnInsert: { repo: repoId, hash: blob.hash, sizeBytes: blob.sizeBytes } },
      { upsert: true, returnDocument: "after", includeResultMetadata: true }
    );
    if (res.lastErrorObject?.updatedExisting) {
      // Another concurrent push already persisted and accounted for this blob
      dupSkippedBytes += blob.sizeBytes;
    } else {
      newlyInsertedHashes.push(blob.hash);
    }
  }

  if (dupSkippedBytes > 0) {
    await releaseRepoStorageBytes(repoId, repoOwnerId, dupSkippedBytes);
  }

  const accountedBytes = verifiedTotalBytes - dupSkippedBytes;

  await insertCommitsIdempotently(repoId, params.input.commits, params.actorId);

  let updatedBranch;
  try {
    updatedBranch = await updateBranchHeadOptimistic({
      repoId,
      name: branchName,
      expectedOldHead: params.input.expectedOldHead,
      newHead: params.input.newHead,
    });
  } catch (err) {
    // Non-fast-forward or protected branch lost the CAS race: roll back newly inserted blob records & quota
    if (newlyInsertedHashes.length > 0) {
      await RepoBlobModel.deleteMany({
        repo: repoId,
        hash: { $in: newlyInsertedHashes },
      });
    }
    if (accountedBytes > 0) {
      await releaseRepoStorageBytes(repoId, repoOwnerId, accountedBytes);
    }
    if (claimedSession) {
      await PushSessionModel.updateOne(
        { _id: claimedSession._id },
        { $set: { status: "released", finalizedAt: null } }
      );
    }
    throw err;
  }

  await recordAuditLog({
    actor: params.actorId,
    action: "repo.pushed",
    target: `${repoId}:${branchName}`,
    ip: params.meta?.ip,
    userAgent: params.meta?.userAgent,
  });

  return {
    branch: updatedBranch.name,
    head: updatedBranch.head,
    commitsCount: verifiedCommits.length,
    addedBytes: accountedBytes,
  };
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
  const stack: Array<{ hash: string; expanded: boolean }> = [
    { hash: targetHead, expanded: false },
  ];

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
      // Defensive cycle break
      state.set(frame.hash, "visited");
      ordered.push(commit);
      continue;
    }

    state.set(frame.hash, "visiting");
    stack.push({ hash: frame.hash, expanded: true });

    // Push parents in reverse order so first parent is visited first (clean parent-before-child ordering)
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

  const normalizedHave =
    params.have && params.have !== "null" ? params.have : null;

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
  const orderedCommits = sortCommitsTopologically(
    branch.head,
    haveAncestors,
    commitsByHash
  );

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
      throw ApiError.notFound(
        `Blob ${hash} was not found in repository`,
        "BLOB_NOT_FOUND"
      );
    }
  }

  const urls = await withStorageGuard(() =>
    mapWithConcurrency(uniqueHashes, STORAGE_CONCURRENCY, async (hash) => {
      const key = buildBlobObjectKey(repoId, hash);
      const getUrl = await storage.getPresignedGetUrl(key, {
        expiresInSeconds: LIMITS.PRESIGNED_URL_TTL_SECONDS,
      });
      return {
        hash,
        sizeBytes: blobMap.get(hash)!,
        getUrl,
        expiresInSeconds: LIMITS.PRESIGNED_URL_TTL_SECONDS,
      };
    })
  );

  return { urls };
}
