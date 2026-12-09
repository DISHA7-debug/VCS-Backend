import {
  CreateBucketCommand,
  HeadBucketCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { hashBlob, hashCommit, hashTree, type TreeEntry } from "@reposphere/core";
import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { LIMITS } from "../src/config/constants";
import { BranchModel } from "../src/db/models/Branch";
import { CommitModel } from "../src/db/models/Commit";
import { PushSessionModel } from "../src/db/models/PushSession";
import { RepoBlobModel } from "../src/db/models/RepoBlob";
import { RepositoryModel } from "../src/db/models/Repository";
import { UserModel } from "../src/db/models/User";
import {
  DEFAULT_ORPHAN_GRACE_MS,
  runOrphanBlobSweep,
} from "../src/jobs/orphanSweep";
import {
  S3StorageProvider,
  buildBlobObjectKey,
  buildRepoObjectsPrefix,
} from "../src/services/storage";

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

const MINIO_ENDPOINT = process.env.S3_ENDPOINT || "http://127.0.0.1:9000";
const MINIO_REGION = process.env.S3_REGION || "us-east-1";
const MINIO_BUCKET = process.env.S3_BUCKET || "reposphere-local";
const MINIO_ACCESS_KEY = process.env.AWS_ACCESS_KEY_ID || "minioadmin";
const MINIO_SECRET_KEY = process.env.AWS_SECRET_ACCESS_KEY || "minioadmin";

function makeCommit(content: string, message: string) {
  const buf = Buffer.from(content, "utf8");
  const blobHash = hashBlob(buf);
  const tree: TreeEntry[] = [
    { mode: "100644", path: "data.txt", blob: blobHash, size: buf.byteLength },
  ];
  const treeHash = hashTree(tree);
  const author = {
    name: "Sweep Dev",
    email: "sweep@example.com",
    timestampSeconds: 1700000100,
  };
  const hash = hashCommit({
    treeHash,
    parents: [],
    authorName: author.name,
    authorEmail: author.email,
    timestampSeconds: author.timestampSeconds,
    message,
  });

  return {
    payload: {
      hash,
      parents: [],
      treeHash,
      tree,
      author,
      message,
    },
    blobHash,
    buf,
  };
}

describe("Phase 2D (c): Orphan-blob sweep job with grace period and dry-run mode", () => {
  const app = createApp({ rateLimitEnabled: false });
  const cleanupRepoIds: string[] = [];

  const storage = new S3StorageProvider({
    bucket: MINIO_BUCKET,
    region: MINIO_REGION,
    endpoint: MINIO_ENDPOINT,
    accessKeyId: MINIO_ACCESS_KEY,
    secretAccessKey: MINIO_SECRET_KEY,
  });

  let token = "";
  let repoId = "";

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    process.env.REFRESH_TOKEN_PEPPER =
      process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
    process.env.S3_ENDPOINT = MINIO_ENDPOINT;
    process.env.S3_BUCKET = MINIO_BUCKET;
    process.env.S3_REGION = MINIO_REGION;
    process.env.AWS_ACCESS_KEY_ID = MINIO_ACCESS_KEY;
    process.env.AWS_SECRET_ACCESS_KEY = MINIO_SECRET_KEY;

    const adminClient = new S3Client({
      region: MINIO_REGION,
      endpoint: MINIO_ENDPOINT,
      forcePathStyle: true,
      credentials: {
        accessKeyId: MINIO_ACCESS_KEY,
        secretAccessKey: MINIO_SECRET_KEY,
      },
    });
    try {
      await adminClient.send(new HeadBucketCommand({ Bucket: MINIO_BUCKET }));
    } catch {
      try {
        await adminClient.send(new CreateBucketCommand({ Bucket: MINIO_BUCKET }));
      } catch (err: unknown) {
        const code =
          (err as { Code?: string; name?: string })?.Code ??
          (err as { name?: string })?.name;
        if (code !== "BucketAlreadyOwnedByYou" && code !== "BucketAlreadyExists") {
          throw err;
        }
      }
    }

    await mongoose.connect(`${TEST_MONGO_URI}_p2d_orphan`);
  });

  afterAll(async () => {
    for (const id of cleanupRepoIds) {
      await storage.deletePrefix(buildRepoObjectsPrefix(id)).catch(() => undefined);
    }
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    for (const id of cleanupRepoIds.splice(0, cleanupRepoIds.length)) {
      await storage.deletePrefix(buildRepoObjectsPrefix(id)).catch(() => undefined);
    }

    await Promise.all([
      UserModel.deleteMany({}),
      RepositoryModel.deleteMany({}),
      CommitModel.deleteMany({}),
      BranchModel.deleteMany({}),
      RepoBlobModel.deleteMany({}),
      PushSessionModel.deleteMany({}),
    ]);

    const reg = await request(app).post("/api/v1/auth/register").send({
      username: "sweeper",
      email: "sweeper@example.com",
      password: "Strong!Password2026",
    });
    token = reg.body.accessToken;

    const repo = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "sweep-repo", visibility: "public" });
    repoId = repo.body.repository.id;
    cleanupRepoIds.push(repoId);
  });

  it("spares in-flight uploads and grace-window blobs, honors --dry-run, and purges stale orphans after 24h grace", async () => {
    // 1. Committed active blob
    const committed = makeCommit("committed-payload", "Committed");
    const initCommitted = await request(app)
      .post("/api/v1/repos/sweeper/sweep-repo/push/init")
      .set("Authorization", `Bearer ${token}`)
      .send({ branch: "main", expectedOldHead: null, commits: [committed.payload] });
    expect(initCommitted.status).toBe(200);
    await fetch(initCommitted.body.missingBlobs[0].putUrl, {
      method: "PUT",
      headers: initCommitted.body.missingBlobs[0].requiredHeaders,
      body: new Uint8Array(committed.buf),
    });
    await request(app)
      .post("/api/v1/repos/sweeper/sweep-repo/push/finalize")
      .set("Authorization", `Bearer ${token}`)
      .send({
        pushId: initCommitted.body.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: committed.payload.hash,
        commits: [committed.payload],
      });
    const committedKey = buildBlobObjectKey(repoId, committed.blobHash);

    // 2. Active in-flight upload (push/init started & uploaded to MinIO, PushSession NOT yet finalized)
    const inFlight = makeCommit("in-flight-upload-payload", "In flight");
    const initInFlight = await request(app)
      .post("/api/v1/repos/sweeper/sweep-repo/push/init")
      .set("Authorization", `Bearer ${token}`)
      .send({
        branch: "feature-inflight",
        expectedOldHead: null,
        commits: [inFlight.payload],
      });
    expect(initInFlight.status).toBe(200);
    const putInFlight = await fetch(initInFlight.body.missingBlobs[0].putUrl, {
      method: "PUT",
      headers: initInFlight.body.missingBlobs[0].requiredHeaders,
      body: new Uint8Array(inFlight.buf),
    });
    expect(putInFlight.status).toBe(200);
    const inFlightKey = buildBlobObjectKey(repoId, inFlight.blobHash);

    // 3. Unreferenced stray orphan uploaded directly to MinIO
    const strayBuf = Buffer.from("stray-orphan-blob-data");
    const strayHash = hashBlob(strayBuf);
    const strayKey = buildBlobObjectKey(repoId, strayHash);
    await storage.put(strayKey, strayBuf);

    // Grace period shorter than push session TTL (<= 10m) must be rejected
    await expect(
      runOrphanBlobSweep({
        repoId,
        gracePeriodMs: LIMITS.PRESIGNED_URL_TTL_SECONDS * 1000,
        storage,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "UNSAFE_GRACE_PERIOD" });

    // Immediate sweep: active survives, in-flight survives, stray inside grace survives!
    const immediate = await runOrphanBlobSweep({
      repoId,
      dryRun: false,
      gracePeriodMs: DEFAULT_ORPHAN_GRACE_MS,
      storage,
    });
    expect(immediate.activeCount).toBe(1);
    expect(immediate.inFlightPreservedCount).toBe(1);
    expect(immediate.withinGraceCount).toBe(1);
    expect(immediate.deletedOrWouldDeleteKeys).toEqual([]);
    expect(await storage.head(committedKey)).not.toBeNull();
    expect(await storage.head(inFlightKey)).not.toBeNull();
    expect(await storage.head(strayKey)).not.toBeNull();

    // Advance simulated clock past 24h while extending in-flight PushSession expiry to stay alive
    const futureNow = new Date(Date.now() + 25 * 60 * 60 * 1000);
    await PushSessionModel.updateOne(
      { _id: initInFlight.body.pushId },
      { $set: { expiresAt: new Date(futureNow.getTime() + 60_000) } }
    );

    // Dry run at T + 25h: identifies strayKey WITHOUT deleting it
    const dryReport = await runOrphanBlobSweep({
      repoId,
      dryRun: true,
      gracePeriodMs: DEFAULT_ORPHAN_GRACE_MS,
      now: futureNow,
      storage,
    });
    expect(dryReport.dryRun).toBe(true);
    expect(dryReport.deletedOrWouldDeleteKeys).toEqual([strayKey]);
    expect(dryReport.inFlightPreservedCount).toBe(1);
    expect(await storage.head(strayKey)).not.toBeNull();

    // Real sweep at T + 25h: deletes ONLY strayKey; committed + in-flight survive untouched!
    const liveReport = await runOrphanBlobSweep({
      repoId,
      dryRun: false,
      gracePeriodMs: DEFAULT_ORPHAN_GRACE_MS,
      now: futureNow,
      storage,
    });
    expect(liveReport.dryRun).toBe(false);
    expect(liveReport.deletedOrWouldDeleteKeys).toEqual([strayKey]);
    expect(liveReport.reclaimedBytes).toBe(strayBuf.byteLength);
    expect(await storage.head(strayKey)).toBeNull();
    expect(await storage.head(committedKey)).not.toBeNull();
    expect(await storage.head(inFlightKey)).not.toBeNull();
  });
});
