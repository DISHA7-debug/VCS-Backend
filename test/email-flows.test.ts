import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "vitest";
import request from "supertest";
import mongoose from "mongoose";
import { createApp } from "../src/app";
import { ActionTokenModel } from "../src/db/models/ActionToken";
import { AuditLogModel } from "../src/db/models/AuditLog";
import { RefreshTokenModel } from "../src/db/models/RefreshToken";
import { UserModel } from "../src/db/models/User";
import {
  InMemoryMailSender,
  setMailSender,
} from "../src/services/mail/MailSender";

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

function extractTokenFromMailText(text: string): string {
  const match = /token=([a-f0-9]+)/i.exec(text);
  if (!match?.[1]) {
    throw new Error(`Token not found in email body: ${text}`);
  }
  return decodeURIComponent(match[1]);
}

describe("Task 1.9: Email verification & password reset flows (hashed single-use tokens, session revocation, MailSender)", () => {
  const app = createApp({ rateLimitEnabled: false });
  const mailTrap = new InMemoryMailSender();

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    process.env.REFRESH_TOKEN_PEPPER =
      process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
    await mongoose.connect(`${TEST_MONGO_URI}_email_flows`);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    mailTrap.clear();
    setMailSender(mailTrap);
    await Promise.all([
      UserModel.deleteMany({}),
      RefreshTokenModel.deleteMany({}),
      ActionTokenModel.deleteMany({}),
      AuditLogModel.deleteMany({}),
    ]);
  });

  afterEach(() => {
    setMailSender(null);
  });

  it("sends hashed single-use email verification token on registration, verifies once, and rejects reuse/expiry", async () => {
    const regRes = await request(app).post("/api/v1/auth/register").send({
      username: "verifyme",
      email: "verifyme@example.com",
      password: "Strong!Password2026",
    });
    expect(regRes.status).toBe(201);
    expect(regRes.body.user.emailVerified).toBe(false);
    expect(mailTrap.sent).toHaveLength(1);
    expect(mailTrap.sent[0]?.subject).toContain("Verify");

    const rawVerifyToken = extractTokenFromMailText(mailTrap.sent[0]!.text);

    // Only hashed token exists in MongoDB — never raw token
    const storedToken = await ActionTokenModel.findOne({ type: "verify_email" });
    expect(storedToken).toBeTruthy();
    expect(storedToken?.tokenHash).not.toBe(rawVerifyToken);

    const verifyRes = await request(app)
      .post("/api/v1/auth/verify-email")
      .send({ token: rawVerifyToken });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.ok).toBe(true);

    const userAfter = await UserModel.findOne({ username: "verifyme" });
    expect(userAfter?.emailVerified).toBe(true);

    // Replay is rejected (single-use)
    const replayRes = await request(app)
      .post("/api/v1/auth/verify-email")
      .send({ token: rawVerifyToken });
    expect(replayRes.status).toBe(400);
    expect(replayRes.body.error.code).toBe("INVALID_ACTION_TOKEN");

    // Expired verification token is rejected
    mailTrap.clear();
    const unverifiedRes = await request(app).post("/api/v1/auth/register").send({
      username: "expiredverify",
      email: "expiredverify@example.com",
      password: "Strong!Password2026",
    });
    expect(unverifiedRes.status).toBe(201);
    const expiredRaw = extractTokenFromMailText(mailTrap.sent[0]!.text);
    await ActionTokenModel.updateMany(
      { user: unverifiedRes.body.user.id, type: "verify_email" },
      { $set: { expiresAt: new Date(Date.now() - 60_000) } }
    );

    const expiredRes = await request(app)
      .post("/api/v1/auth/verify-email")
      .send({ token: expiredRaw });
    expect(expiredRes.status).toBe(400);

    // Resend verification issues fresh token and ignores already-verified account cleanly
    const resendRes = await request(app)
      .post("/api/v1/auth/resend-verification")
      .send({ email: "expiredverify@example.com" });
    expect(resendRes.status).toBe(202);
    expect(mailTrap.sent).toHaveLength(2);
  });

  it("forgot-password returns 202 for unknown/known emails, reset-password revokes all sessions and sends password-changed email", async () => {
    const regRes = await request(app).post("/api/v1/auth/register").send({
      username: "resetuser",
      email: "resetuser@example.com",
      password: "OldStrong!Password2026",
    });
    expect(regRes.status).toBe(201);

    const loginRes = await request(app).post("/api/v1/auth/login").send({
      email: "resetuser@example.com",
      password: "OldStrong!Password2026",
    });
    const oldAccessToken = loginRes.body.accessToken as string;
    const oldRefreshCookie = extractCookieValue(
      loginRes.headers["set-cookie"] as unknown as string[],
      "rsp_refresh"
    );

    mailTrap.clear();

    // Unknown email returns neutral 202 and sends zero emails
    const unknownForgot = await request(app)
      .post("/api/v1/auth/forgot-password")
      .send({ email: "nobody@example.com" });
    expect(unknownForgot.status).toBe(202);
    expect(mailTrap.sent).toHaveLength(0);

    // Known email returns identical 202 and emails a 30-min reset token (never leaked in body)
    const knownForgot = await request(app)
      .post("/api/v1/auth/forgot-password")
      .send({ email: "resetuser@example.com" });
    expect(knownForgot.status).toBe(202);
    expect(knownForgot.body.message).toBe(unknownForgot.body.message);
    expect(mailTrap.sent).toHaveLength(1);
    expect(mailTrap.sent[0]?.subject).toContain("Reset");

    const resetToken = extractTokenFromMailText(mailTrap.sent[0]!.text);
    expect(JSON.stringify(knownForgot.body)).not.toContain(resetToken);

    const resetDoc = await ActionTokenModel.findOne({ type: "reset_password" });
    expect(resetDoc).toBeTruthy();
    expect(resetDoc?.tokenHash).not.toBe(resetToken);
    expect(
      resetDoc!.expiresAt.getTime() - Date.now()
    ).toBeLessThanOrEqual(30 * 60 * 1000 + 5000);

    // Weak password rejected before consuming token
    const weakReset = await request(app)
      .post("/api/v1/auth/reset-password")
      .send({ token: resetToken, password: "password1234" });
    expect(weakReset.status).toBe(400);
    expect(weakReset.body.error.code).toBe("WEAK_PASSWORD");

    // Valid reset updates password, revokes all sessions + bumps tokenVersion, emails confirmation
    const resetOk = await request(app)
      .post("/api/v1/auth/reset-password")
      .send({ token: resetToken, password: "NewStrong!Password2026" });
    expect(resetOk.status).toBe(200);
    expect(resetOk.headers["cache-control"]).toBe("no-store");

    // Confirmation mail sent
    expect(mailTrap.sent).toHaveLength(2);
    expect(mailTrap.sent[1]?.subject).toContain("password changed");

    // Reset token is single-use
    const resetReplay = await request(app)
      .post("/api/v1/auth/reset-password")
      .send({ token: resetToken, password: "AnotherStrong!Password2026" });
    expect(resetReplay.status).toBe(400);

    // Old access JWT rejected immediately (tokenVersion bumped) and old refresh cookie revoked
    const oldJwtCheck = await request(app)
      .get("/api/v1/me")
      .set("Authorization", `Bearer ${oldAccessToken}`);
    expect(oldJwtCheck.status).toBe(401);

    const oldRefreshCheck = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${oldRefreshCookie}`);
    expect(oldRefreshCheck.status).toBe(401);

    // Old password no longer works; new password logs in
    const oldPassLogin = await request(app).post("/api/v1/auth/login").send({
      email: "resetuser@example.com",
      password: "OldStrong!Password2026",
    });
    expect(oldPassLogin.status).toBe(401);

    const newPassLogin = await request(app).post("/api/v1/auth/login").send({
      email: "resetuser@example.com",
      password: "NewStrong!Password2026",
    });
    expect(newPassLogin.status).toBe(200);

    const resetAudit = await AuditLogModel.findOne({ action: "auth.password_reset" });
    expect(resetAudit).toBeTruthy();
  });

  it("rate limits POST /api/v1/auth/forgot-password with 429 RATE_LIMITED", async () => {
    const limitedApp = createApp({ rateLimitEnabled: true });

    for (let i = 0; i < 10; i++) {
      const res = await request(limitedApp)
        .post("/api/v1/auth/forgot-password")
        .send({ email: `target${i}@example.com` });
      expect(res.status).toBe(202);
    }

    const eleventh = await request(limitedApp)
      .post("/api/v1/auth/forgot-password")
      .send({ email: "target11@example.com" });
    expect(eleventh.status).toBe(429);
    expect(eleventh.body.error.code).toBe("RATE_LIMITED");
  });
});
