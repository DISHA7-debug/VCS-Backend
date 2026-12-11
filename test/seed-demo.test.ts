import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { AuditLogModel } from "../src/db/models/AuditLog";
import { BranchModel } from "../src/db/models/Branch";
import { CommitModel } from "../src/db/models/Commit";
import { IssueModel } from "../src/db/models/Issue";
import { PushSessionModel } from "../src/db/models/PushSession";
import { RepoBlobModel } from "../src/db/models/RepoBlob";
import { RepositoryModel } from "../src/db/models/Repository";
import { UserModel } from "../src/db/models/User";
import {
  DEMO_REPO_SPECS,
  DEMO_USERNAME,
  assertSeedAllowed,
  runSeedDemo,
} from "../src/jobs/seedDemo";
import {
  buildIsolatedBucketName,
  destroyTestBucket,
  ensureTestBucket,
} from "./helpers/minioBucket";

const TEST_MONGO_URI = process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";
const MINIO_ENDPOINT = process.env.S3_ENDPOINT || "http://127.0.0.1:9000";
const MINIO_REGION = process.env.S3_REGION || "us-east-1";
const MINIO_BUCKET = buildIsolatedBucketName("seed-demo");
const MINIO_ACCESS_KEY = process.env.AWS_ACCESS_KEY_ID || "minioadmin";
const MINIO_SECRET_KEY = process.env.AWS_SECRET_ACCESS_KEY || "minioadmin";
const MINIO_CONFIG = {
  endpoint: MINIO_ENDPOINT,
  region: MINIO_REGION,
  accessKeyId: MINIO_ACCESS_KEY,
  secretAccessKey: MINIO_SECRET_KEY,
};

describe("npm run seed:demo job", () => {
  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET =
      process.env.JWT_ACCESS_SECRET || "fake-test-jwt-secret-minimum-32-chars";
    process.env.REFRESH_TOKEN_PEPPER =
      process.env.REFRESH_TOKEN_PEPPER || "fake-test-pepper-minimum-32-chars";
    process.env.S3_ENDPOINT = MINIO_ENDPOINT;
    process.env.S3_REGION = MINIO_REGION;
    process.env.S3_BUCKET = MINIO_BUCKET;
    process.env.AWS_ACCESS_KEY_ID = MINIO_ACCESS_KEY;
    process.env.AWS_SECRET_ACCESS_KEY = MINIO_SECRET_KEY;

    await ensureTestBucket(MINIO_BUCKET, MINIO_CONFIG);

    await mongoose.connect(`${TEST_MONGO_URI}_seed_demo`);
    await Promise.all([
      UserModel.deleteMany({}),
      RepositoryModel.deleteMany({}),
      CommitModel.deleteMany({}),
      BranchModel.deleteMany({}),
      PushSessionModel.deleteMany({}),
      RepoBlobModel.deleteMany({}),
      IssueModel.deleteMany({}),
      AuditLogModel.deleteMany({}),
    ]);
  });

  afterAll(async () => {
    await destroyTestBucket(MINIO_BUCKET, MINIO_CONFIG);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it("refuses to run when NODE_ENV=production unless explicitly overridden", () => {
    expect(() => assertSeedAllowed("production", false)).toThrow(/Refusing to run demo seed/);
    expect(() => assertSeedAllowed("production", true)).not.toThrow();
    expect(() => assertSeedAllowed("development", false)).not.toThrow();
  });

  it("seeds public demo repositories via real API push and is idempotent across re-runs", async () => {
    const firstRun = await runSeedDemo();
    expect(firstRun.userCreated).toBe(true);
    expect(firstRun.username).toBe(DEMO_USERNAME);
    expect(firstRun.repos).toHaveLength(DEMO_REPO_SPECS.length);
    for (const r of firstRun.repos) {
      expect(r.status).toBe("created");
      expect(r.commitsPushed).toBeGreaterThanOrEqual(2);
      expect(r.headHash).toMatch(/^[a-f0-9]{64}$/);
    }

    // Anonymous caller can browse public repos, commits, and compare diff cleanly
    const app = createApp({ rateLimitEnabled: false });
    const publicList = await request(app).get("/api/v1/repos");
    expect(publicList.status).toBe(200);
    expect(publicList.body.items.length).toBe(DEMO_REPO_SPECS.length);

    const commitsRes = await request(app).get(`/api/v1/repos/${DEMO_USERNAME}/core-hash/commits`);
    expect(commitsRes.status).toBe(200);
    expect(commitsRes.body.items).toHaveLength(2);

    const head = commitsRes.body.items[0].hash;
    const base = commitsRes.body.items[1].hash;
    const compareRes = await request(app).get(
      `/api/v1/repos/${DEMO_USERNAME}/core-hash/compare/${base}...${head}`
    );
    expect(compareRes.status).toBe(200);
    expect(compareRes.body.modified.length).toBeGreaterThanOrEqual(1);
    expect(compareRes.body.added.some((a: { path: string }) => a.path === "src/verify.ts")).toBe(
      true
    );

    // Re-running seedDemo must be completely idempotent
    const secondRun = await runSeedDemo();
    expect(secondRun.userCreated).toBe(false);
    expect(secondRun.issuesCreated).toBe(0);
    for (const r of secondRun.repos) {
      expect(r.status).toBe("skipped");
      expect(r.commitsPushed).toBe(0);
    }
  });
});
