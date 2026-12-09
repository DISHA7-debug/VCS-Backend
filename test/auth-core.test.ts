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
import * as passwordModule from "../src/modules/auth/password";

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

function extractCookieValue(setCookieHeader: string[] | undefined, name: string): string | null {
  const entry = setCookieHeader?.find((c) => c.startsWith(`${name}=`));
  if (!entry) return null;
  const part = entry.split(";")[0];
  return part ? part.slice(name.length + 1) : null;
}

describe("Task 1.6 (Part 1): Core auth (argon2id, register, login, refresh, logout, cookies)", () => {
  const app = createApp({ rateLimitEnabled: false });

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    process.env.REFRESH_TOKEN_PEPPER = process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
    await mongoose.connect(`${TEST_MONGO_URI}_auth_core`);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await Promise.all([UserModel.deleteMany({}), RefreshTokenModel.deleteMany({})]);
  });

  it("registers with argon2id, rejects weak/common passwords, and returns neutral 202 for existing emails", async () => {
    const commonRes = await request(app).post("/api/v1/auth/register").send({
      username: "alice",
      email: "alice@example.com",
      password: "password1234",
    });
    expect(commonRes.status).toBe(400);
    expect(commonRes.body.error.code).toBe("WEAK_PASSWORD");

    const regRes = await request(app).post("/api/v1/auth/register").send({
      username: "Alice",
      email: "ALICE@example.com",
      password: "Strong!Password2026",
    });
    expect(regRes.status).toBe(201);
    expect(regRes.headers["cache-control"]).toBe("no-store");
    expect(regRes.body.accessToken).toBeTypeOf("string");
    expect(regRes.body.user.username).toBe("alice");
    expect(regRes.body.user.passwordHash).toBeUndefined();
    expect(regRes.body.user.email).toBeUndefined();

    const setCookies = regRes.headers["set-cookie"] as unknown as string[] | undefined;
    const refreshCookieLine = setCookies?.find((c) => c.startsWith("rsp_refresh="));
    expect(refreshCookieLine).toBeDefined();
    expect(refreshCookieLine).toContain("HttpOnly");
    expect(refreshCookieLine).toContain("Secure");
    expect(refreshCookieLine).toContain("SameSite=Lax");
    expect(refreshCookieLine).toContain("Path=/api/v1/auth");

    const dbUser = await UserModel.findOne({ username: "alice" }).select("+passwordHash");
    expect(dbUser?.passwordHash?.startsWith("$argon2id$")).toBe(true);
    expect(dbUser?.emailVerified).toBe(false);

    // Duplicate email returns neutral 202 without setting a session cookie
    const dupEmailRes = await request(app).post("/api/v1/auth/register").send({
      username: "otheruser",
      email: "alice@example.com",
      password: "AnotherStrong!Password2026",
    });
    expect(dupEmailRes.status).toBe(202);
    expect(dupEmailRes.headers["set-cookie"]).toBeUndefined();
  });

  it("returns identical 401 message for unknown email vs wrong password and runs dummy hash comparison", async () => {
    await request(app).post("/api/v1/auth/register").send({
      username: "bob",
      email: "bob@example.com",
      password: "BobStrong!Password2026",
    });

    const dummySpy = vi.spyOn(passwordModule, "verifyDummyPassword");

    const unknownRes = await request(app).post("/api/v1/auth/login").send({
      email: "nobody@example.com",
      password: "AnyPassword12345!",
    });
    expect(dummySpy).toHaveBeenCalledTimes(1);
    dummySpy.mockRestore();

    const wrongPassRes = await request(app).post("/api/v1/auth/login").send({
      email: "bob@example.com",
      password: "WrongPassword12345!",
    });

    expect(unknownRes.status).toBe(401);
    expect(wrongPassRes.status).toBe(401);
    expect(unknownRes.body.error.code).toBe(wrongPassRes.body.error.code);
    expect(unknownRes.body.error.message).toBe(wrongPassRes.body.error.message);
  });

  it("signs access JWT with pinned claims (no email/PII), rotates refresh token, and revokes on logout", async () => {
    await request(app).post("/api/v1/auth/register").send({
      username: "carol",
      email: "carol@example.com",
      password: "CarolStrong!Password2026",
    });

    const loginRes = await request(app).post("/api/v1/auth/login").send({
      email: "carol@example.com",
      password: "CarolStrong!Password2026",
    });
    expect(loginRes.status).toBe(200);

    const decoded = jwt.decode(loginRes.body.accessToken) as Record<string, unknown>;
    expect(decoded.sub).toBeTypeOf("string");
    expect(decoded.iss).toBe("reposphere-api");
    expect(decoded.aud).toBe("reposphere-web");
    expect(decoded.ver).toBe(0);
    expect(decoded.role).toBe("user");
    expect(decoded.jti).toBeTypeOf("string");
    expect(decoded.email).toBeUndefined();

    const firstRefresh = extractCookieValue(
      loginRes.headers["set-cookie"] as unknown as string[] | undefined,
      "rsp_refresh"
    );
    expect(firstRefresh).toBeTruthy();

    // Refresh issues new access token + new rotated refresh cookie
    const refreshRes = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${firstRefresh}`);
    expect(refreshRes.status).toBe(200);
    expect(refreshRes.headers["cache-control"]).toBe("no-store");
    const secondRefresh = extractCookieValue(
      refreshRes.headers["set-cookie"] as unknown as string[] | undefined,
      "rsp_refresh"
    );
    expect(secondRefresh).toBeTruthy();
    expect(secondRefresh).not.toBe(firstRefresh);

    // Logout revokes the family and clears cookie
    const logoutRes = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", `rsp_refresh=${secondRefresh}`);
    expect(logoutRes.status).toBe(200);

    const afterLogoutRefresh = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${secondRefresh}`);
    expect(afterLogoutRefresh.status).toBe(401);
  });

  it("relaxes Secure flag on refresh cookie only when NODE_ENV=development", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    try {
      const res = await request(app).post("/api/v1/auth/register").send({
        username: "devuser",
        email: "devuser@example.com",
        password: "DevStrong!Password2026",
      });
      const cookieLine = (
        res.headers["set-cookie"] as unknown as string[] | undefined
      )?.find((c) => c.startsWith("rsp_refresh="));
      expect(cookieLine).toContain("HttpOnly");
      expect(cookieLine).not.toContain("Secure");
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });

  it("emits Deprecation header on legacy /signup and /login thin wrappers", async () => {
    const signup = await request(app).post("/signup").send({
      username: "legacyuser",
      email: "legacy@example.com",
      password: "LegacyStrong!Password2026",
    });
    expect(signup.status).toBe(201);
    expect(signup.headers.deprecation).toBe("true");
    expect(signup.headers.link).toContain("/api/v1");

    const login = await request(app).post("/login").send({
      email: "legacy@example.com",
      password: "LegacyStrong!Password2026",
    });
    expect(login.status).toBe(200);
    expect(login.headers.deprecation).toBe("true");
  });
});
