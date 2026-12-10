import {
  RESERVED_USERNAMES,
  validateBranchNameCore,
  validateUsername,
} from "@reposphere/core";
import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { assertValidBranchName } from "../cli/src/repo-store";
import { createApp } from "../src/app";
import { AuditLogModel } from "../src/db/models/AuditLog";
import { RefreshTokenModel } from "../src/db/models/RefreshToken";
import { UserModel } from "../src/db/models/User";
import { validateBranchName } from "../src/modules/vcs/branch.service";
import { setMailSender } from "../src/services/mail/MailSender";

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

describe("Reserved usernames (case-insensitive) & slash-free branch names", () => {
  const app = createApp({ rateLimitEnabled: false });

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET =
      process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    process.env.REFRESH_TOKEN_PEPPER =
      process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
    process.env.S3_BUCKET = process.env.S3_BUCKET || "reposphere-local";
    process.env.S3_REGION = process.env.S3_REGION || "us-east-1";

    setMailSender({ async send() {} });
    await mongoose.connect(`${TEST_MONGO_URI}_reserved_names`);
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

  it("rejects all required frontend, API, and system reserved usernames case-insensitively at registration", async () => {
    const requiredReserved = [
      "login",
      "register",
      "settings",
      "new",
      "explore",
      "u",
      "api",
      "docs",
      "admin",
      "about",
      "help",
      "support",
      "static",
      "assets",
      "healthz",
      "robots",
      "verify-email",
      "forgot-password",
      "reset-password",
    ];
    for (const name of requiredReserved) {
      expect(RESERVED_USERNAMES.has(name)).toBe(true);
    }

    // Core validator checks case-insensitively (e.g., Login, ADMIN)
    expect(() => validateUsername("Login")).toThrow();
    expect(() => validateUsername("SETTINGS")).toThrow();

    // POST /api/v1/auth/register rejects mixed-case & lowercase reserved names
    for (const bad of ["login", "Admin", "SETTINGS", "Explore", "Assets", "healthz"]) {
      const res = await request(app).post("/api/v1/auth/register").send({
        username: bad,
        email: `${bad.toLowerCase()}@example.com`,
        password: "Strong!Password2026",
      });
      expect(res.status).toBe(400);
    }

    // Legacy POST /signup delegates through registerUser and also rejects reserved names
    const legacyRes = await request(app).post("/signup").send({
      username: "Admin",
      email: "legacy-admin@example.com",
      password: "Strong!Password2026",
    });
    expect(legacyRes.status).toBe(400);
    expect(legacyRes.body.error.code).toBe("RESERVED_USERNAME");
  });

  it("rejects reserved usernames on PATCH /api/v1/me username changes while allowing valid unique renames", async () => {
    const reg = await request(app).post("/api/v1/auth/register").send({
      username: "alice-dev",
      email: "alice@example.com",
      password: "Strong!Password2026",
    });
    expect(reg.status).toBe(201);
    const token = reg.body.accessToken as string;

    const regOther = await request(app).post("/api/v1/auth/register").send({
      username: "bob-dev",
      email: "bob@example.com",
      password: "Strong!Password2026",
    });
    expect(regOther.status).toBe(201);

    // Reserved username change rejected case-insensitively
    for (const bad of ["Settings", "API", "support", "Admin"]) {
      const res = await request(app)
        .patch("/api/v1/me")
        .set("Authorization", `Bearer ${token}`)
        .send({ username: bad });
      expect(res.status).toBe(400);
    }

    // Duplicate non-reserved username returns 409 USERNAME_TAKEN
    const conflictRes = await request(app)
      .patch("/api/v1/me")
      .set("Authorization", `Bearer ${token}`)
      .send({ username: "Bob-Dev" });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.error.code).toBe("USERNAME_TAKEN");

    // Valid unique username succeeds and is immediately reachable at GET /api/v1/users/:username
    const okRes = await request(app)
      .patch("/api/v1/me")
      .set("Authorization", `Bearer ${token}`)
      .send({ username: "Alice-Renamed" });
    expect(okRes.status).toBe(200);
    expect(okRes.body.user.username).toBe("alice-renamed");

    const profileRes = await request(app).get("/api/v1/users/alice-renamed");
    expect(profileRes.status).toBe(200);
    expect(profileRes.body.user.username).toBe("alice-renamed");
  });

  it("forbids '/' in branch names consistently across @reposphere/core, server, and CLI", () => {
    expect(validateBranchNameCore("feat-login")).toBe("feat-login");
    expect(validateBranchName("release-1.0")).toBe("release-1.0");
    expect(assertValidBranchName("hotfix_2026")).toBe("hotfix_2026");

    for (const slashBranch of ["feat/login", "release/v1", "a/b/c"]) {
      expect(() => validateBranchNameCore(slashBranch)).toThrow();
      expect(() => validateBranchName(slashBranch)).toThrow();
      expect(() => assertValidBranchName(slashBranch)).toThrow();
    }
  });
});
