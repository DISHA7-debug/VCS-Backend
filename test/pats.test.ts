import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import mongoose from "mongoose";
import { createApp } from "../src/app";
import { AuditLogModel } from "../src/db/models/AuditLog";
import { PersonalAccessTokenModel } from "../src/db/models/PersonalAccessToken";
import { RefreshTokenModel } from "../src/db/models/RefreshToken";
import { RepositoryModel } from "../src/db/models/Repository";
import { UserModel } from "../src/db/models/User";
import { authenticate, requireScopes } from "../src/middleware/authenticate";
import { authorize } from "../src/middleware/authorize";

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

describe("Task 2.6: Personal Access Tokens (rsp_, hash-only, scopes, JWT-only management, expiry/revoke)", () => {
  let ownerId = "";
  let aliceJwt = "";
  let bobJwt = "";

  const app = createApp({
    rateLimitEnabled: false,
    registerTestRoutes: (a) => {
      a.post(
        "/pat-test/push",
        authenticate(),
        (req, _res, next) => {
          req.repo = { owner: ownerId, visibility: "public" };
          next();
        },
        authorize("repo:push"),
        (_req, res) => res.status(200).json({ ok: true })
      );
      a.get(
        "/pat-test/user-read",
        authenticate(),
        requireScopes("user:read"),
        (_req, res) => res.status(200).json({ ok: true })
      );
    },
  });

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    process.env.REFRESH_TOKEN_PEPPER =
      process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
    await mongoose.connect(`${TEST_MONGO_URI}_pats`);
    await PersonalAccessTokenModel.syncIndexes();
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await Promise.all([
      UserModel.deleteMany({}),
      RefreshTokenModel.deleteMany({}),
      PersonalAccessTokenModel.deleteMany({}),
      RepositoryModel.deleteMany({}),
      AuditLogModel.deleteMany({}),
    ]);

    const alice = await request(app).post("/api/v1/auth/register").send({
      username: "pat-alice",
      email: "pat-alice@example.com",
      password: "Strong!Password2026",
    });
    ownerId = alice.body.user.id;
    aliceJwt = alice.body.accessToken;

    const bob = await request(app).post("/api/v1/auth/register").send({
      username: "pat-bob",
      email: "pat-bob@example.com",
      password: "Strong!Password2026",
    });
    bobJwt = bob.body.accessToken;
  });

  it("creates rsp_ PAT shown once, stores only tokenHash, enforces JWT-only /me/tokens & /me/sessions, revokes & expires", async () => {
    const createRes = await request(app)
      .post("/api/v1/me/tokens")
      .set("Authorization", `Bearer ${aliceJwt}`)
      .send({ name: "laptop-cli", scopes: ["repo:read", "repo:write"], expiresInDays: 30 });

    expect(createRes.status).toBe(201);
    expect(createRes.headers["cache-control"]).toBe("no-store");
    const rawPat = createRes.body.token as string;
    expect(rawPat).toMatch(/^rsp_[a-f0-9]{8}_[a-f0-9]{48}$/);
    const patId = createRes.body.personalAccessToken.id as string;

    // DB stores hash only, never plaintext token
    const stored = await PersonalAccessTokenModel.findById(patId);
    expect(stored).toBeTruthy();
    expect(stored?.tokenHash).not.toBe(rawPat);
    expect(stored?.prefix).toBe(rawPat.slice(4, 12));

    // Listing never exposes tokenHash or raw token
    const listRes = await request(app)
      .get("/api/v1/me/tokens")
      .set("Authorization", `Bearer ${aliceJwt}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.tokens).toHaveLength(1);
    expect(JSON.stringify(listRes.body)).not.toContain(rawPat);
    expect(JSON.stringify(listRes.body)).not.toContain("tokenHash");

    // Full-scoped PAT still CANNOT manage /me/tokens or /me/sessions or PATCH /me (JWT-only)
    const allScopesRes = await request(app)
      .post("/api/v1/me/tokens")
      .set("Authorization", `Bearer ${aliceJwt}`)
      .send({ name: "full", scopes: ["repo:read", "repo:write", "user:read"] });
    const fullPat = allScopesRes.body.token as string;

    for (const reqPromise of [
      request(app).get("/api/v1/me/tokens").set("Authorization", `Bearer ${fullPat}`),
      request(app)
        .post("/api/v1/me/tokens")
        .set("Authorization", `Bearer ${fullPat}`)
        .send({ name: "x", scopes: ["repo:read"] }),
      request(app).get("/api/v1/me/sessions").set("Authorization", `Bearer ${fullPat}`),
      request(app)
        .patch("/api/v1/me")
        .set("Authorization", `Bearer ${fullPat}`)
        .send({ bio: "nope" }),
    ]) {
      const res = await reqPromise;
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("JWT_REQUIRED");
    }

    // Bob cannot revoke Alice's PAT (IDOR 404)
    const idorRevoke = await request(app)
      .delete(`/api/v1/me/tokens/${patId}`)
      .set("Authorization", `Bearer ${bobJwt}`);
    expect(idorRevoke.status).toBe(404);

    // Alice revokes PAT -> subsequent auth fails with 401
    const revokeOk = await request(app)
      .delete(`/api/v1/me/tokens/${patId}`)
      .set("Authorization", `Bearer ${aliceJwt}`);
    expect(revokeOk.status).toBe(200);

    const afterRevoke = await request(app)
      .post("/pat-test/push")
      .set("Authorization", `Bearer ${rawPat}`);
    expect(afterRevoke.status).toBe(401);

    // Expired PAT fails with 401
    await PersonalAccessTokenModel.updateOne(
      { _id: allScopesRes.body.personalAccessToken.id },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );
    const expiredCheck = await request(app)
      .get("/pat-test/user-read")
      .set("Authorization", `Bearer ${fullPat}`);
    expect(expiredCheck.status).toBe(401);
  });

  it("enforces repo:read, repo:write, and user:read scopes across read, push, repo, issue, and private resources", async () => {
    await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${aliceJwt}`)
      .send({ name: "pub", visibility: "public" });
    await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${aliceJwt}`)
      .send({ name: "sec", visibility: "private" });

    const readPat = (
      await request(app)
        .post("/api/v1/me/tokens")
        .set("Authorization", `Bearer ${aliceJwt}`)
        .send({ name: "ci-readonly", scopes: ["repo:read"] })
    ).body.token as string;

    const writePat = (
      await request(app)
        .post("/api/v1/me/tokens")
        .set("Authorization", `Bearer ${aliceJwt}`)
        .send({ name: "dev-write", scopes: ["repo:write"] })
    ).body.token as string;

    const userPat = (
      await request(app)
        .post("/api/v1/me/tokens")
        .set("Authorization", `Bearer ${aliceJwt}`)
        .send({ name: "profile-only", scopes: ["user:read"] })
    ).body.token as string;

    // repo:read PAT can read public & own private repo, CANNOT push, create repo, update repo, or open issue
    expect(
      (
        await request(app)
          .get("/api/v1/repos/pat-alice/sec")
          .set("Authorization", `Bearer ${readPat}`)
      ).status
    ).toBe(200);
    const readPush = await request(app)
      .post("/pat-test/push")
      .set("Authorization", `Bearer ${readPat}`);
    expect(readPush.status).toBe(403);
    expect(readPush.body.error.code).toBe("INSUFFICIENT_SCOPE");

    expect(
      (
        await request(app)
          .post("/api/v1/repos")
          .set("Authorization", `Bearer ${readPat}`)
          .send({ name: "new-by-read", visibility: "public" })
      ).status
    ).toBe(403);

    expect(
      (
        await request(app)
          .post("/api/v1/repos/pat-alice/pub/issues")
          .set("Authorization", `Bearer ${readPat}`)
          .send({ title: "Should fail" })
      ).status
    ).toBe(403);

    expect(
      (
        await request(app)
          .get("/api/v1/me")
          .set("Authorization", `Bearer ${readPat}`)
      ).status
    ).toBe(403);

    // repo:write PAT CAN push, create repo, open issues, and updates lastUsedAt
    expect(
      (
        await request(app)
          .post("/pat-test/push")
          .set("Authorization", `Bearer ${writePat}`)
      ).status
    ).toBe(200);
    expect(
      (
        await request(app)
          .post("/api/v1/repos/pat-alice/pub/issues")
          .set("Authorization", `Bearer ${writePat}`)
          .send({ title: "Opened via PAT" })
      ).status
    ).toBe(201);

    // user:read PAT CAN read /api/v1/me, CANNOT access private repo (404) or push (403)
    expect(
      (
        await request(app)
          .get("/api/v1/me")
          .set("Authorization", `Bearer ${userPat}`)
      ).status
    ).toBe(200);
    expect(
      (
        await request(app)
          .get("/api/v1/repos/pat-alice/sec")
          .set("Authorization", `Bearer ${userPat}`)
      ).status
    ).toBe(404);
    expect(
      (
        await request(app)
          .post("/pat-test/push")
          .set("Authorization", `Bearer ${userPat}`)
      ).status
    ).toBe(403);

    // lastUsedAt recorded on write PAT
    const writePrefix = writePat.slice(4, 12);
    const dbWritePat = await PersonalAccessTokenModel.findOne({ prefix: writePrefix });
    expect(dbWritePat?.lastUsedAt).not.toBeNull();
  });
});
