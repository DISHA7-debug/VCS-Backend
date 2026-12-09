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
import { RepositoryModel } from "../src/db/models/Repository";
import { UserModel } from "../src/db/models/User";
import {
  InMemoryMailSender,
  setMailSender,
} from "../src/services/mail/MailSender";

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

function extractTokenFromMailText(text: string): string {
  const match = /token=([a-f0-9]+)/i.exec(text);
  if (!match?.[1]) {
    throw new Error(`Token not found in email body: ${text}`);
  }
  return decodeURIComponent(match[1]);
}

describe("Phase 1B Follow-ups: anti-enumeration registration notice & unverified-user repo policy", () => {
  const app = createApp({ rateLimitEnabled: false });
  const mailTrap = new InMemoryMailSender();
  const prevFlag = process.env.REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS;

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    process.env.REFRESH_TOKEN_PEPPER =
      process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
    await mongoose.connect(`${TEST_MONGO_URI}_p1b_followups`);
  });

  afterAll(async () => {
    if (prevFlag === undefined) {
      delete process.env.REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS;
    } else {
      process.env.REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS = prevFlag;
    }
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    mailTrap.clear();
    setMailSender(mailTrap);
    delete process.env.REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS;
    await Promise.all([
      UserModel.deleteMany({}),
      RefreshTokenModel.deleteMany({}),
      ActionTokenModel.deleteMany({}),
      RepositoryModel.deleteMany({}),
      AuditLogModel.deleteMany({}),
    ]);
  });

  afterEach(() => {
    setMailSender(null);
  });

  it("returns neutral 202 and emails existing owner when registering with an existing email, and 409 for conflicting new-email username", async () => {
    const first = await request(app).post("/api/v1/auth/register").send({
      username: "existinguser",
      email: "existing@example.com",
      password: "Strong!Password2026",
    });
    expect(first.status).toBe(201);
    expect(mailTrap.sent).toHaveLength(1);
    mailTrap.clear();

    // Existing email with different username -> neutral 202 + notification mail to existing owner
    const dupEmail = await request(app).post("/api/v1/auth/register").send({
      username: "differentname",
      email: "EXISTING@example.com",
      password: "AnotherStrong!Password2026",
    });
    expect(dupEmail.status).toBe(202);
    expect(dupEmail.body.message).toBe(
      "Check your email for verification instructions."
    );
    expect(dupEmail.headers["set-cookie"]).toBeUndefined();
    expect(dupEmail.body.accessToken).toBeUndefined();
    expect(mailTrap.sent).toHaveLength(1);
    expect(mailTrap.sent[0]?.to).toBe("existing@example.com");
    expect(mailTrap.sent[0]?.subject).toContain("registration attempt");

    mailTrap.clear();

    // New email with already-taken username -> 409 USERNAME_TAKEN (public namespace)
    const dupUsername = await request(app).post("/api/v1/auth/register").send({
      username: "existinguser",
      email: "brandnew@example.com",
      password: "AnotherStrong!Password2026",
    });
    expect(dupUsername.status).toBe(409);
    expect(dupUsername.body.error.code).toBe("USERNAME_TAKEN");
    expect(mailTrap.sent).toHaveLength(0);
  });

  it("blocks unverified users from creating or publishing public repos when REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS=true", async () => {
    process.env.REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS = "true";

    const regRes = await request(app).post("/api/v1/auth/register").send({
      username: "unverified-dev",
      email: "unverified@example.com",
      password: "Strong!Password2026",
    });
    expect(regRes.status).toBe(201);
    const token = regRes.body.accessToken as string;
    const verifyToken = extractTokenFromMailText(mailTrap.sent[0]!.text);

    // Unverified user CANNOT create public repo
    const blockedPublic = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "my-public-repo", visibility: "public" });
    expect(blockedPublic.status).toBe(403);
    expect(blockedPublic.body.error.code).toBe("EMAIL_NOT_VERIFIED");

    // Unverified user CAN create private repo, but CANNOT flip it to public yet
    const allowedPrivate = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "my-private-repo", visibility: "private" });
    expect(allowedPrivate.status).toBe(201);

    const blockedFlip = await request(app)
      .patch("/api/v1/repos/unverified-dev/my-private-repo")
      .set("Authorization", `Bearer ${token}`)
      .send({ visibility: "public" });
    expect(blockedFlip.status).toBe(403);
    expect(blockedFlip.body.error.code).toBe("EMAIL_NOT_VERIFIED");

    // When flag is disabled, unverified user CAN create public repo
    process.env.REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS = "false";
    const allowedWithFlagOff = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "flag-off-public", visibility: "public" });
    expect(allowedWithFlagOff.status).toBe(201);

    // Re-enable flag, verify email, and verify both creation and visibility flip now succeed
    process.env.REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS = "true";
    const verifyRes = await request(app)
      .post("/api/v1/auth/verify-email")
      .send({ token: verifyToken });
    expect(verifyRes.status).toBe(200);

    const allowedAfterVerify = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "verified-public", visibility: "public" });
    expect(allowedAfterVerify.status).toBe(201);

    const flipAfterVerify = await request(app)
      .patch("/api/v1/repos/unverified-dev/my-private-repo")
      .set("Authorization", `Bearer ${token}`)
      .send({ visibility: "public" });
    expect(flipAfterVerify.status).toBe(200);
  });
});
