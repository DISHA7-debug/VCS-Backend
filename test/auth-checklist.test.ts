import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  vi,
} from "vitest";
import request from "supertest";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import { createApp } from "../src/app";
import { UserModel } from "../src/db/models/User";
import { RefreshTokenModel } from "../src/db/models/RefreshToken";
import { AuditLogModel } from "../src/db/models/AuditLog";
import * as passwordModule from "../src/modules/auth/password";

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

function extractCookieValue(
  setCookieHeader: string[] | undefined,
  name: string
): string | null {
  const entry = setCookieHeader?.find((c) => c.startsWith(`${name}=`));
  if (!entry) return null;
  const part = entry.split(";")[0];
  return part ? part.slice(name.length + 1) : null;
}

describe("Task 1.6 (Part 2): Refresh reuse detection, logout-all, sessions, audit logs, and auth checklist", () => {
  const app = createApp({ rateLimitEnabled: false });

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    process.env.REFRESH_TOKEN_PEPPER =
      process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
    await mongoose.connect(`${TEST_MONGO_URI}_auth_checklist`);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await Promise.all([
      UserModel.deleteMany({}),
      RefreshTokenModel.deleteMany({}),
      AuditLogModel.deleteMany({}),
    ]);
  });

  it("revokes the entire refresh token family on reuse and writes an AuditLog entry", async () => {
    const regRes = await request(app).post("/api/v1/auth/register").send({
      username: "reuser",
      email: "reuser@example.com",
      password: "Strong!Password2026",
    });
    expect(regRes.status).toBe(201);

    const token1 = extractCookieValue(
      regRes.headers["set-cookie"] as unknown as string[],
      "rsp_refresh"
    );
    expect(token1).toBeTruthy();

    // Legitimate rotation: token1 -> token2 -> token3 (replacement token2 is now used)
    const rotRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${token1}`);
    expect(rotRes.status).toBe(200);
    const token2 = extractCookieValue(
      rotRes.headers["set-cookie"] as unknown as string[],
      "rsp_refresh"
    );
    expect(token2).toBeTruthy();
    expect(token2).not.toBe(token1);

    const rot2Res = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${token2}`);
    expect(rot2Res.status).toBe(200);
    const token3 = extractCookieValue(
      rot2Res.headers["set-cookie"] as unknown as string[],
      "rsp_refresh"
    );
    expect(token3).toBeTruthy();

    // Replay of old token1 after its replacement was already used triggers reuse detection and revokes token3 too
    const replayRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${token1}`);
    expect(replayRes.status).toBe(401);
    expect(replayRes.body.error.code).toBe("REFRESH_REUSE_DETECTED");

    // Newer legitimate token3 must now also fail because entire family is revoked
    const afterReuseRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${token3}`);
    expect(afterReuseRes.status).toBe(401);

    const audit = await AuditLogModel.findOne({
      action: "auth.refresh.reuse_detected",
    });
    expect(audit).toBeTruthy();
    expect(audit?.actor).toBeTruthy();
  });

  it("logout-all revokes all refresh families, bumps tokenVersion so existing JWTs fail, and lists/revokes sessions", async () => {
    await request(app).post("/api/v1/auth/register").send({
      username: "multisess",
      email: "multi@example.com",
      password: "Strong!Password2026",
    });

    const loginA = await request(app)
      .post("/api/v1/auth/login")
      .set("User-Agent", "Browser-A")
      .send({ email: "multi@example.com", password: "Strong!Password2026" });
    const loginB = await request(app)
      .post("/api/v1/auth/login")
      .set("User-Agent", "Browser-B")
      .send({ email: "multi@example.com", password: "Strong!Password2026" });

    const jwtA = loginA.body.accessToken as string;
    const refreshA = extractCookieValue(
      loginA.headers["set-cookie"] as unknown as string[],
      "rsp_refresh"
    );
    const refreshB = extractCookieValue(
      loginB.headers["set-cookie"] as unknown as string[],
      "rsp_refresh"
    );

    const sessionsRes = await request(app)
      .get("/api/v1/me/sessions")
      .set("Authorization", `Bearer ${jwtA}`);
    expect(sessionsRes.status).toBe(200);
    expect(sessionsRes.body.sessions.length).toBeGreaterThanOrEqual(2);
    for (const s of sessionsRes.body.sessions) {
      expect(s.tokenHash).toBeUndefined();
      expect(s.familyId).toBeTypeOf("string");
    }

    // Revoke single session works
    const firstFamily = sessionsRes.body.sessions[0].familyId as string;
    const revokeOne = await request(app)
      .delete(`/api/v1/me/sessions/${firstFamily}`)
      .set("Authorization", `Bearer ${jwtA}`);
    expect(revokeOne.status).toBe(200);

    // Another user cannot revoke first user's session (IDOR protection)
    const otherReg = await request(app).post("/api/v1/auth/register").send({
      username: "attacker",
      email: "attacker@example.com",
      password: "Strong!Password2026",
    });
    const otherFamily = (
      await request(app)
        .get("/api/v1/me/sessions")
        .set("Authorization", `Bearer ${otherReg.body.accessToken}`)
    ).body.sessions[0].familyId;

    const idorDelete = await request(app)
      .delete(`/api/v1/me/sessions/${otherFamily}`)
      .set("Authorization", `Bearer ${jwtA}`);
    expect(idorDelete.status).toBe(404);

    // logout-all revokes remaining sessions and bumps tokenVersion
    const logoutAllRes = await request(app)
      .post("/api/v1/auth/logout-all")
      .set("Authorization", `Bearer ${jwtA}`);
    expect(logoutAllRes.status).toBe(200);

    // Existing jwtA is immediately rejected because tokenVersion changed
    const afterLogoutJwt = await request(app)
      .get("/api/v1/me/sessions")
      .set("Authorization", `Bearer ${jwtA}`);
    expect(afterLogoutJwt.status).toBe(401);

    // Both refresh cookies A and B are revoked
    const refARes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${refreshA}`);
    const refBRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${refreshB}`);
    expect(refARes.status).toBe(401);
    expect(refBRes.status).toBe(401);

    const logoutAllAudit = await AuditLogModel.findOne({ action: "auth.logout_all" });
    expect(logoutAllAudit).toBeTruthy();
  });

  it("uses constant-time dummy hash on unknown email and returns identical error status/message", async () => {
    await request(app).post("/api/v1/auth/register").send({
      username: "bob",
      email: "bob@example.com",
      password: "Strong!Password2026",
    });

    const dummySpy = vi.spyOn(passwordModule, "verifyDummyPassword");

    const unknownRes = await request(app).post("/api/v1/auth/login").send({
      email: "nobody@example.com",
      password: "Wrong!Password2026",
    });
    expect(dummySpy).toHaveBeenCalledTimes(1);

    const wrongPassRes = await request(app).post("/api/v1/auth/login").send({
      email: "bob@example.com",
      password: "Wrong!Password2026",
    });
    dummySpy.mockRestore();

    expect(unknownRes.status).toBe(401);
    expect(wrongPassRes.status).toBe(401);
    expect(unknownRes.body.error.code).toBe(wrongPassRes.body.error.code);
    expect(unknownRes.body.error.message).toBe(wrongPassRes.body.error.message);

    const failureLogs = await AuditLogModel.find({ action: "auth.login.failure" });
    expect(failureLogs.length).toBe(2);
  });

  it("rejects forged JWTs with alg: none, wrong secret, or wrong iss/aud", async () => {
    const regRes = await request(app).post("/api/v1/auth/register").send({
      username: "jwtuser",
      email: "jwtuser@example.com",
      password: "Strong!Password2026",
    });
    const userId = regRes.body.user.id as string;

    const headerB64 = Buffer.from(
      JSON.stringify({ alg: "none", typ: "JWT" })
    ).toString("base64url");
    const payloadB64 = Buffer.from(
      JSON.stringify({
        sub: userId,
        ver: 0,
        role: "user",
        iss: "reposphere-api",
        aud: "reposphere-web",
      })
    ).toString("base64url");
    const algNoneToken = `${headerB64}.${payloadB64}.`;

    const wrongSigToken = jwt.sign(
      { ver: 0, role: "user" },
      "wrong-secret-padding-32-characters",
      {
        algorithm: "HS256",
        subject: userId,
        issuer: "reposphere-api",
        audience: "reposphere-web",
      }
    );

    const wrongIssToken = jwt.sign(
      { ver: 0, role: "user" },
      process.env.JWT_ACCESS_SECRET!,
      {
        algorithm: "HS256",
        subject: userId,
        issuer: "other-issuer",
        audience: "reposphere-web",
      }
    );

    for (const bad of [algNoneToken, wrongSigToken, wrongIssToken]) {
      const res = await request(app)
        .get("/api/v1/me/sessions")
        .set("Authorization", `Bearer ${bad}`);
      expect(res.status).toBe(401);
    }
  });

  it("enforces strict rate limiting (429 RATE_LIMITED) on POST /api/v1/auth/login", async () => {
    const limitedApp = createApp({ rateLimitEnabled: true });

    for (let i = 0; i < 10; i++) {
      const res = await request(limitedApp).post("/api/v1/auth/login").send({
        email: `user${i}@example.com`,
        password: "Wrong!Password2026",
      });
      expect(res.status).toBe(401);
    }

    const eleventh = await request(limitedApp).post("/api/v1/auth/login").send({
      email: "user11@example.com",
      password: "Wrong!Password2026",
    });
    expect(eleventh.status).toBe(429);
    expect(eleventh.body.error.code).toBe("RATE_LIMITED");
  });

  it("never leaks passwordHash, tokenHash, resetToken, or user emails in any auth/session response snapshot", async () => {
    const regRes = await request(app).post("/api/v1/auth/register").send({
      username: "snapuser",
      email: "secret-mail@example.com",
      password: "Strong!Password2026",
    });
    const loginRes = await request(app).post("/api/v1/auth/login").send({
      email: "secret-mail@example.com",
      password: "Strong!Password2026",
    });
    const refreshCookie = extractCookieValue(
      loginRes.headers["set-cookie"] as unknown as string[],
      "rsp_refresh"
    );
    const refreshRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${refreshCookie}`);
    const sessionsRes = await request(app)
      .get("/api/v1/me/sessions")
      .set("Authorization", `Bearer ${loginRes.body.accessToken}`);

    const combined = JSON.stringify({
      reg: regRes.body,
      login: loginRes.body,
      refresh: refreshRes.body,
      sessions: sessionsRes.body,
    });

    expect(combined).not.toContain("passwordHash");
    expect(combined).not.toContain("tokenHash");
    expect(combined).not.toContain("resetToken");
    expect(combined).not.toContain("secret-mail@example.com");
    expect(combined).not.toContain("Strong!Password2026");

    expect(Object.keys(regRes.body.user).sort()).toEqual([
      "counts",
      "createdAt",
      "emailVerified",
      "id",
      "role",
      "username",
    ]);
  });
});
