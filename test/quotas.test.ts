import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import mongoose from "mongoose";
import { createApp } from "../src/app";
import { RepositoryModel } from "../src/db/models/Repository";
import { UserModel } from "../src/db/models/User";
import {
  assertStorageQuotaAvailable,
  releaseRepoStorageBytes,
  reserveStorageQuotaAtomic,
} from "../src/modules/storage/quota.service";
import {
  buildIsolatedBucketName,
  destroyTestBucket,
  ensureTestBucket,
  getTestMinioConfig,
} from "./helpers/minioBucket";

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";
const MINIO_BUCKET = buildIsolatedBucketName("quotas");

describe("Phase 2A (d): Per-repo and per-user storage quotas", () => {
  const app = createApp({ rateLimitEnabled: false });
  const prevRepoQuota = process.env.REPO_QUOTA_BYTES;
  const prevUserQuota = process.env.USER_QUOTA_BYTES;
  const prevBucket = process.env.S3_BUCKET;

  let userId = "";
  let token = "";
  let repoAId = "";
  let repoBId = "";

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    process.env.REFRESH_TOKEN_PEPPER =
      process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
    const cfg = getTestMinioConfig();
    process.env.S3_ENDPOINT = cfg.endpoint;
    process.env.S3_REGION = cfg.region;
    process.env.S3_BUCKET = MINIO_BUCKET;
    process.env.AWS_ACCESS_KEY_ID = cfg.accessKeyId;
    process.env.AWS_SECRET_ACCESS_KEY = cfg.secretAccessKey;
    await ensureTestBucket(MINIO_BUCKET, cfg);
    await mongoose.connect(`${TEST_MONGO_URI}_quotas`);
  });

  afterAll(async () => {
    await destroyTestBucket(MINIO_BUCKET, getTestMinioConfig());
    if (prevBucket === undefined) delete process.env.S3_BUCKET;
    else process.env.S3_BUCKET = prevBucket;

    if (prevRepoQuota === undefined) delete process.env.REPO_QUOTA_BYTES;
    else process.env.REPO_QUOTA_BYTES = prevRepoQuota;

    if (prevUserQuota === undefined) delete process.env.USER_QUOTA_BYTES;
    else process.env.USER_QUOTA_BYTES = prevUserQuota;

    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    process.env.REPO_QUOTA_BYTES = "1000";
    process.env.USER_QUOTA_BYTES = "1500";

    await Promise.all([UserModel.deleteMany({}), RepositoryModel.deleteMany({})]);

    const reg = await request(app).post("/api/v1/auth/register").send({
      username: "quota-user",
      email: "quota-user@example.com",
      password: "Strong!Password2026",
    });
    userId = reg.body.user.id;
    token = reg.body.accessToken;

    const rA = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "repo-a", visibility: "public" });
    const rB = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "repo-b", visibility: "public" });

    repoAId = rA.body.repository.id;
    repoBId = rB.body.repository.id;
  });

  it("enforces per-repo and multi-repo per-user quotas with atomic rollback on overflow", async () => {
    // 800 bytes in repoA fits inside both repo (1000) and user (1500) quotas
    const res1 = await reserveStorageQuotaAtomic({
      repoId: repoAId,
      userId,
      additionalBytes: 800,
    });
    expect(res1).toEqual({ repoSizeBytes: 800, userStorageBytes: 800 });

    // Adding 300 more to repoA exceeds repo quota (800 + 300 > 1000) -> 413 REPO_QUOTA_EXCEEDED
    await expect(
      assertStorageQuotaAvailable({ repoId: repoAId, userId, additionalBytes: 300 })
    ).rejects.toMatchObject({ statusCode: 413, code: "REPO_QUOTA_EXCEEDED" });

    await expect(
      reserveStorageQuotaAtomic({ repoId: repoAId, userId, additionalBytes: 300 })
    ).rejects.toMatchObject({ statusCode: 413, code: "REPO_QUOTA_EXCEEDED" });

    // Adding 800 to repoB fits repoB quota (800 <= 1000) but exceeds user quota (800 + 800 > 1500)
    await expect(
      reserveStorageQuotaAtomic({ repoId: repoBId, userId, additionalBytes: 800 })
    ).rejects.toMatchObject({ statusCode: 413, code: "USER_QUOTA_EXCEEDED" });

    // RepoB must remain rolled back to 0 after user quota failure
    const repoB = await RepositoryModel.findById(repoBId);
    const user = await UserModel.findById(userId);
    expect(repoB?.sizeBytes).toBe(0);
    expect(user?.counts?.storageBytes).toBe(800);
  });

  it("prevents concurrent oversubscription and reclaims quota on delete or release", async () => {
    process.env.REPO_QUOTA_BYTES = "1000";
    process.env.USER_QUOTA_BYTES = "5000";

    // Two parallel 600-byte reservations on the same 1000-byte capped repo: only one may succeed
    const results = await Promise.allSettled([
      reserveStorageQuotaAtomic({ repoId: repoAId, userId, additionalBytes: 600 }),
      reserveStorageQuotaAtomic({ repoId: repoAId, userId, additionalBytes: 600 }),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter(
      (r) => r.status === "rejected"
    ) as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason.code).toBe("REPO_QUOTA_EXCEEDED");

    const repoAfter = await RepositoryModel.findById(repoAId);
    expect(repoAfter?.sizeBytes).toBe(600);

    // Partial release works and floors safely at 0
    await releaseRepoStorageBytes(repoAId, userId, 100);
    expect((await RepositoryModel.findById(repoAId))?.sizeBytes).toBe(500);
    expect((await UserModel.findById(userId))?.counts?.storageBytes).toBe(500);

    // Deleting repoA reclaims remaining 500 bytes from user's storageBytes
    const delRes = await request(app)
      .delete("/api/v1/repos/quota-user/repo-a")
      .set("Authorization", `Bearer ${token}`);
    expect(delRes.status).toBe(200);

    const meRes = await request(app)
      .get("/api/v1/me")
      .set("Authorization", `Bearer ${token}`);
    expect(meRes.body.user.counts.storageBytes).toBe(0);
  });
});
