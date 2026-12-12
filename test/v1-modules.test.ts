import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import mongoose from "mongoose";
import { createApp } from "../src/app";
import { UserModel } from "../src/db/models/User";
import { RepositoryModel } from "../src/db/models/Repository";
import { IssueModel } from "../src/db/models/Issue";
import { AuditLogModel } from "../src/db/models/AuditLog";
import {
  buildIsolatedBucketName,
  destroyTestBucket,
  ensureTestBucket,
  getTestMinioConfig,
} from "./helpers/minioBucket";

const TEST_MONGO_URI = process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";
const MINIO_BUCKET = buildIsolatedBucketName("v1-modules");

describe("Task 1.8: /api/v1 users, repos, issues modules & audit 3.2 regression suite", () => {
  const app = createApp({ rateLimitEnabled: false });
  const prevBucket = process.env.S3_BUCKET;

  let aliceToken = "";
  let bobToken = "";
  let carolToken = "";

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    process.env.REFRESH_TOKEN_PEPPER = process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
    const cfg = getTestMinioConfig();
    process.env.S3_ENDPOINT = cfg.endpoint;
    process.env.S3_REGION = cfg.region;
    process.env.S3_BUCKET = MINIO_BUCKET;
    process.env.AWS_ACCESS_KEY_ID = cfg.accessKeyId;
    process.env.AWS_SECRET_ACCESS_KEY = cfg.secretAccessKey;
    await ensureTestBucket(MINIO_BUCKET, cfg);
    await mongoose.connect(`${TEST_MONGO_URI}_v1_modules`);
    await Promise.all([
      UserModel.syncIndexes(),
      RepositoryModel.syncIndexes(),
      IssueModel.syncIndexes(),
    ]);
  });

  afterAll(async () => {
    await destroyTestBucket(MINIO_BUCKET, getTestMinioConfig());
    if (prevBucket === undefined) delete process.env.S3_BUCKET;
    else process.env.S3_BUCKET = prevBucket;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await Promise.all([
      UserModel.deleteMany({}),
      RepositoryModel.deleteMany({}),
      IssueModel.deleteMany({}),
      AuditLogModel.deleteMany({}),
    ]);

    const register = async (username: string) => {
      const res = await request(app)
        .post("/api/v1/auth/register")
        .send({
          username,
          email: `${username}@example.com`,
          password: "Strong!Password2026",
        });
      return res.body.accessToken as string;
    };

    aliceToken = await register("alice-v1");
    bobToken = await register("bob-v1");
    carolToken = await register("carol-v1");
  });

  it("supports GET|PATCH /api/v1/me and strips email/passwordHash from public user profiles", async () => {
    const meRes = await request(app).get("/api/v1/me").set("Authorization", `Bearer ${aliceToken}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.email).toBe("alice-v1@example.com");
    expect(meRes.body.user.passwordHash).toBeUndefined();
    expect(meRes.body.user.storageQuotaBytes).toBeGreaterThan(0);

    const patchMe = await request(app)
      .patch("/api/v1/me")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ bio: "Systems student", avatarUrl: "https://example.com/a.png" });
    expect(patchMe.status).toBe(200);
    expect(patchMe.body.user.bio).toBe("Systems student");

    // Reject non-https avatarUrl schemes and malformed URLs
    for (const invalidAvatar of [
      "http://example.com/a.png",
      "javascript:alert(1)",
      "data:image/png;base64,iVBORw0KGgo=",
      "https://",
    ]) {
      const rejectedAvatar = await request(app)
        .patch("/api/v1/me")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ avatarUrl: invalidAvatar });
      expect(rejectedAvatar.status).toBe(400);
    }

    // Allow clearing avatarUrl with an empty string
    const clearedAvatar = await request(app)
      .patch("/api/v1/me")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ avatarUrl: "" });
    expect(clearedAvatar.status).toBe(200);
    expect(clearedAvatar.body.user.avatarUrl).toBeUndefined();

    // Reject mass-assignment attempts
    const badPatch = await request(app)
      .patch("/api/v1/me")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ bio: "ok", role: "admin" });
    expect(badPatch.status).toBe(400);

    // Public profile never contains email or passwordHash
    const publicRes = await request(app).get("/api/v1/users/alice-v1");
    expect(publicRes.status).toBe(200);
    expect(publicRes.body.user.username).toBe("alice-v1");
    expect(publicRes.body.user.email).toBeUndefined();
    expect(publicRes.body.user.passwordHash).toBeUndefined();
    expect(publicRes.body.user.storageQuotaBytes).toBeUndefined();
  });

  it("enforces per-owner unique repository names, visibility gating, cursor pagination, and RBAC settings/delete", async () => {
    // Both Alice and Bob can own a repo named "app", but Alice cannot create a duplicate "APP"
    const aliceApp = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ name: "app", visibility: "public", description: "Alice app" });
    expect(aliceApp.status).toBe(201);
    expect(aliceApp.body.repository.owner.username).toBe("alice-v1");

    const bobApp = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${bobToken}`)
      .send({ name: "app", visibility: "public", description: "Bob app" });
    expect(bobApp.status).toBe(201);

    const aliceDup = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ name: "APP", visibility: "private" });
    expect(aliceDup.status).toBe(409);
    expect(aliceDup.body.error.code).toBe("REPO_EXISTS");

    // Private repo creation and hidden 404 behavior
    const aliceSecret = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ name: "secret-core", visibility: "private" });
    expect(aliceSecret.status).toBe(201);

    expect((await request(app).get("/api/v1/repos/alice-v1/secret-core")).status).toBe(404);
    expect(
      (
        await request(app)
          .get("/api/v1/repos/alice-v1/secret-core")
          .set("Authorization", `Bearer ${bobToken}`)
      ).status
    ).toBe(404);

    // Public list excludes private repo, supports cursor pagination
    const page1 = await request(app).get("/api/v1/repos?limit=1");
    expect(page1.status).toBe(200);
    expect(page1.body.items).toHaveLength(1);
    expect(page1.body.nextCursor).toBeTypeOf("string");

    const page2 = await request(app).get(
      `/api/v1/repos?limit=1&cursor=${encodeURIComponent(page1.body.nextCursor)}`
    );
    expect(page2.status).toBe(200);
    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.items[0].id).not.toBe(page1.body.items[0].id);
    expect(page2.body.nextCursor).toBeNull();

    // User repos list hides secret-core from Bob, shows to Alice, and shows to collaborator Bob after grant
    const bobViewAlice = await request(app)
      .get("/api/v1/users/alice-v1/repos")
      .set("Authorization", `Bearer ${bobToken}`);
    expect(bobViewAlice.body.items.map((r: { name: string }) => r.name)).toEqual(["app"]);

    const addCollab = await request(app)
      .put("/api/v1/repos/alice-v1/secret-core/collaborators/bob-v1")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ role: "write" });
    expect(addCollab.status).toBe(200);

    const bobCanViewSecret = await request(app)
      .get("/api/v1/repos/alice-v1/secret-core")
      .set("Authorization", `Bearer ${bobToken}`);
    expect(bobCanViewSecret.status).toBe(200);

    // Write collaborator CANNOT change repo settings or delete repo (403)
    const bobPatchSettings = await request(app)
      .patch("/api/v1/repos/alice-v1/secret-core")
      .set("Authorization", `Bearer ${bobToken}`)
      .send({ description: "hijack" });
    expect(bobPatchSettings.status).toBe(403);

    const bobDelete = await request(app)
      .delete("/api/v1/repos/alice-v1/secret-core")
      .set("Authorization", `Bearer ${bobToken}`);
    expect(bobDelete.status).toBe(403);

    // Owner updates & deletes successfully and decrements repo count
    const aliceDelete = await request(app)
      .delete("/api/v1/repos/alice-v1/secret-core")
      .set("Authorization", `Bearer ${aliceToken}`);
    expect(aliceDelete.status).toBe(200);

    const aliceMe = await request(app)
      .get("/api/v1/me")
      .set("Authorization", `Bearer ${aliceToken}`);
    expect(aliceMe.body.user.counts.repos).toBe(1);
  });

  it("allocates unique sequential issue numbers atomically under concurrent creation and enforces issue RBAC", async () => {
    await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ name: "tracker", visibility: "public" });

    // Concurrent issue creations
    const created = await Promise.all(
      [1, 2, 3, 4, 5].map((i) =>
        request(app)
          .post("/api/v1/repos/alice-v1/tracker/issues")
          .set("Authorization", `Bearer ${bobToken}`)
          .send({ title: `Concurrent issue ${i}`, body: `Details ${i}` })
      )
    );
    for (const res of created) {
      expect(res.status).toBe(201);
    }
    const numbers = created.map((r) => r.body.issue.number as number).sort((a, b) => a - b);
    expect(numbers).toEqual([1, 2, 3, 4, 5]);

    const repoAfterCreate = await request(app).get("/api/v1/repos/alice-v1/tracker");
    expect(repoAfterCreate.body.repository.openIssueCount).toBe(5);

    // Non-author non-member (Carol) CANNOT edit Bob's issue (#1)
    const carolEdit = await request(app)
      .patch("/api/v1/repos/alice-v1/tracker/issues/1")
      .set("Authorization", `Bearer ${carolToken}`)
      .send({ title: "hijack" });
    expect(carolEdit.status).toBe(403);

    // Author Bob CAN close his own issue #1 -> openIssueCount drops to 4
    const bobClose = await request(app)
      .patch("/api/v1/repos/alice-v1/tracker/issues/1")
      .set("Authorization", `Bearer ${bobToken}`)
      .send({ state: "closed" });
    expect(bobClose.status).toBe(200);
    expect(bobClose.body.issue.state).toBe("closed");
    expect(bobClose.body.issue.closedAt).toBeTruthy();

    const repoAfterClose = await request(app).get("/api/v1/repos/alice-v1/tracker");
    expect(repoAfterClose.body.repository.openIssueCount).toBe(4);

    // Owner Alice CAN delete Bob's closed issue; Bob CANNOT delete even his own issue without edit_any
    const bobDelete = await request(app)
      .delete("/api/v1/repos/alice-v1/tracker/issues/1")
      .set("Authorization", `Bearer ${bobToken}`);
    expect(bobDelete.status).toBe(403);

    const aliceDelete = await request(app)
      .delete("/api/v1/repos/alice-v1/tracker/issues/1")
      .set("Authorization", `Bearer ${aliceToken}`);
    expect(aliceDelete.status).toBe(200);

    // Filter issues by state
    const openIssues = await request(app).get(
      "/api/v1/repos/alice-v1/tracker/issues?state=open&limit=2"
    );
    expect(openIssues.status).toBe(200);
    expect(openIssues.body.items).toHaveLength(2);
    expect(openIssues.body.nextCursor).toBeTypeOf("string");

    // Snapshot check: zero email or passwordHash leaks across v1 endpoints
    const serialized = JSON.stringify({
      repo: repoAfterClose.body,
      issues: openIssues.body,
    });
    expect(serialized).not.toContain("passwordHash");
    expect(serialized).not.toContain("@example.com");
  });

  it("returns 404 for removed legacy pre-v1 routes", async () => {
    const legacyChecks: Array<[string, string]> = [
      ["POST", "/signup"],
      ["POST", "/login"],
      ["GET", "/allUsers"],
      ["GET", "/userProfile/650000000000000000000001"],
      ["POST", "/repo/create"],
      ["GET", "/repo/all"],
      ["GET", "/repo/650000000000000000000001"],
      ["POST", "/issue/create"],
      ["GET", "/issue/all"],
    ];

    for (const [method, reqPath] of legacyChecks) {
      const res = await request(app)[method.toLowerCase() as "get" | "post"](reqPath);
      expect(res.status, `${method} ${reqPath}`).toBe(404);
    }
  });
});
