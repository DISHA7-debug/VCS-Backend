import { LIMITS } from "../config/constants";
import { PushSessionModel } from "../db/models/PushSession";
import { RepoBlobModel } from "../db/models/RepoBlob";
import { sweepExpiredPushSessions } from "../modules/vcs/transfer.service";
import {
  BLOB_KEY_REGEX,
  buildRepoObjectsPrefix,
  createStorageProviderFromEnv,
  type StorageProvider,
} from "../services/storage";
import { ApiError } from "../utils/apiError";

export const DEFAULT_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
export const MIN_ORPHAN_GRACE_MS = (LIMITS.PRESIGNED_URL_TTL_SECONDS + 60) * 1000;

export interface OrphanSweepOptions {
  dryRun?: boolean;
  gracePeriodMs?: number;
  repoId?: string;
  now?: Date;
  storage?: StorageProvider;
}

export interface OrphanSweepReport {
  dryRun: boolean;
  gracePeriodMs: number;
  scannedCount: number;
  activeCount: number;
  inFlightPreservedCount: number;
  withinGraceCount: number;
  expiredSessionsReleased: number;
  deletedOrWouldDeleteKeys: string[];
  reclaimedBytes: number;
}

function parseRepoKey(key: string): { repoId: string; hash: string } | null {
  if (!BLOB_KEY_REGEX.test(key)) return null;
  const parts = key.split("/");
  // repos/<repoId>/objects/<hash>
  if (parts.length !== 4) return null;
  return { repoId: parts[1]!, hash: parts[3]! };
}

export async function runOrphanBlobSweep(
  options: OrphanSweepOptions = {}
): Promise<OrphanSweepReport> {
  const dryRun = options.dryRun ?? false;
  const gracePeriodMs = options.gracePeriodMs ?? DEFAULT_ORPHAN_GRACE_MS;
  const now = options.now ?? new Date();
  const storage = options.storage ?? createStorageProviderFromEnv();

  if (!Number.isFinite(gracePeriodMs) || gracePeriodMs < MIN_ORPHAN_GRACE_MS) {
    throw ApiError.badRequest(
      "UNSAFE_GRACE_PERIOD",
      `Orphan sweep grace period must be at least ${MIN_ORPHAN_GRACE_MS}ms (longer than push session lifetime)`
    );
  }

  let expiredSessionsReleased: number;
  if (dryRun) {
    expiredSessionsReleased = await PushSessionModel.countDocuments({
      status: "pending",
      expiresAt: { $lte: now },
      ...(options.repoId ? { repo: options.repoId } : {}),
    });
  } else {
    const expiredSweep = await sweepExpiredPushSessions(storage);
    expiredSessionsReleased = expiredSweep.releasedSessions;
  }

  const prefix = options.repoId ? buildRepoObjectsPrefix(options.repoId) : "repos/";
  const objects = await storage.listObjects(prefix);

  const parsedEntries = objects
    .map((obj) => ({ obj, parsed: parseRepoKey(obj.key) }))
    .filter((item): item is { obj: (typeof objects)[number]; parsed: { repoId: string; hash: string } } =>
      item.parsed !== null
    );

  if (parsedEntries.length === 0) {
    return {
      dryRun,
      gracePeriodMs,
      scannedCount: 0,
      activeCount: 0,
      inFlightPreservedCount: 0,
      withinGraceCount: 0,
      expiredSessionsReleased,
      deletedOrWouldDeleteKeys: [],
      reclaimedBytes: 0,
    };
  }

  const repoIds = [...new Set(parsedEntries.map((e) => e.parsed.repoId))];

  const [recordedBlobs, activeSessions] = await Promise.all([
    RepoBlobModel.find({ repo: { $in: repoIds } })
      .select("repo hash")
      .lean<Array<{ repo: unknown; hash: string }>>(),
    PushSessionModel.find({
      repo: { $in: repoIds },
      status: { $in: ["pending", "finalizing"] },
      expiresAt: { $gt: now },
    })
      .select("repo unrecordedBlobs.hash manifestBlobs.hash")
      .lean<
        Array<{
          repo: unknown;
          unrecordedBlobs?: Array<{ hash: string }>;
          manifestBlobs?: Array<{ hash: string }>;
        }>
      >(),
  ]);

  const recordedByRepo = new Map<string, Set<string>>();
  for (const row of recordedBlobs) {
    const rid = String(row.repo);
    let set = recordedByRepo.get(rid);
    if (!set) {
      set = new Set();
      recordedByRepo.set(rid, set);
    }
    set.add(row.hash);
  }

  const inFlightByRepo = new Map<string, Set<string>>();
  for (const session of activeSessions) {
    const rid = String(session.repo);
    let set = inFlightByRepo.get(rid);
    if (!set) {
      set = new Set();
      inFlightByRepo.set(rid, set);
    }
    for (const b of session.unrecordedBlobs ?? []) set.add(b.hash);
    for (const b of session.manifestBlobs ?? []) set.add(b.hash);
  }

  let activeCount = 0;
  let inFlightPreservedCount = 0;
  let withinGraceCount = 0;
  let reclaimedBytes = 0;
  const deletedOrWouldDeleteKeys: string[] = [];

  for (const { obj, parsed } of parsedEntries) {
    if (recordedByRepo.get(parsed.repoId)?.has(parsed.hash)) {
      activeCount++;
      continue;
    }

    if (inFlightByRepo.get(parsed.repoId)?.has(parsed.hash)) {
      inFlightPreservedCount++;
      continue;
    }

    const ageMs = obj.lastModified
      ? now.getTime() - obj.lastModified.getTime()
      : 0;
    if (ageMs < gracePeriodMs) {
      withinGraceCount++;
      continue;
    }

    deletedOrWouldDeleteKeys.push(obj.key);
    reclaimedBytes += obj.sizeBytes;
    if (!dryRun) {
      await storage.delete(obj.key);
    }
  }

  return {
    dryRun,
    gracePeriodMs,
    scannedCount: parsedEntries.length,
    activeCount,
    inFlightPreservedCount,
    withinGraceCount,
    expiredSessionsReleased,
    deletedOrWouldDeleteKeys,
    reclaimedBytes,
  };
}
