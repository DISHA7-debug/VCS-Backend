import mongoose from "mongoose";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { AuditLogModel } from "../src/db/models/AuditLog";
import { RefreshTokenModel } from "../src/db/models/RefreshToken";
import { UserModel } from "../src/db/models/User";
import { setMailSender } from "../src/services/mail/MailSender";

const TEST_MONGO_URI = process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";
const TEST_PASSWORD = "FakeTestPassword!2026";

function getCookieHeaders(res: request.Response): string[] {
  const raw = res.headers["set-cookie"];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [String(raw)];
}

function findCookieLine(res: request.Response, name: string): string | undefined {
  return getCookieHeaders(res).find((line) => line.startsWith(`${name}=`));
}

function extractCookieValue(res: request.Response, name: string): string | null {
  const line = findCookieLine(res, name);
  if (!line) return null;
  const val = line.slice(name.length + 1).split(";")[0];
  return val ?? null;
}

describe("Refresh rate-limiting and rs_session hint cookie", () => {
  const rateLimitedApp = createApp({ rateLimitEnabled: true });
  const app = createApp({ rateLimitEnabled: false });

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET =
      process.env.JWT_ACCESS_SECRET || "fake-test-jwt-secret-minimum-32-chars";
    process.env.REFRESH_TOKEN_PEPPER =
      process.env.REFRESH_TOKEN_PEPPER || "fake-test-pepper-minimum-32-chars";
    process.env.S3_BUCKET = process.env.S3_BUCKET || "reposphere-local";
    process.env.S3_REGION = process.env.S3_REGION || "us-east-1";

    setMailSender({ async send() {} });
    await mongoose.connect(`${TEST_MONGO_URI}_refresh_rl`);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  afterEach(async () => {
    await Promise.all([
      UserModel.deleteMany({}),
      RefreshTokenModel.deleteMany({}),
      AuditLogModel.deleteMany({}),
    ]);
  });

  it("allows 35 consecutive valid refreshes but blocks repeated failing refresh probes at 429", async () => {
    const reg = await request(rateLimitedApp).post("/api/v1/auth/register").send({
      username: "rluser1",
      email: "rluser1@example.com",
      password: TEST_PASSWORD,
    });
    expect(reg.status).toBe(201);

    let currentRefresh = extractCookieValue(reg, "rsp_refresh")!;
    expect(currentRefresh).toBeTruthy();

    for (let i = 0; i < 35; i += 1) {
      const res = await request(rateLimitedApp)
        .post("/api/v1/auth/refresh")
        .set("Cookie", `rsp_refresh=${currentRefresh}`);
      expect(res.status).toBe(200);
      const nextCookie = extractCookieValue(res, "rsp_refresh");
      expect(nextCookie).toBeTruthy();
      currentRefresh = nextCookie!;
    }

    // Repeated invalid refresh attempts hit the stricter 15-failure IP cap
    for (let i = 0; i < 15; i += 1) {
      const badRes = await request(rateLimitedApp)
        .post("/api/v1/auth/refresh")
        .set("Cookie", "rsp_refresh=invalid_token_probe");
      expect(badRes.status).toBe(401);
    }

    const blocked = await request(rateLimitedApp)
      .post("/api/v1/auth/refresh")
      .set("Cookie", "rsp_refresh=invalid_token_probe");
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("RATE_LIMITED");
  });

  it("sets rs_session=1 with non-HttpOnly Lax Path=/ attributes and clears it on logout, logout-all, reuse revocation, and password reset", async () => {
    const resetLinks: string[] = [];
    setMailSender({
      async send(msg) {
        if (msg.text) resetLinks.push(msg.text);
      },
    });

    // 1. Register sets rs_session=1 alongside rsp_refresh
    const reg = await request(app).post("/api/v1/auth/register").send({
      username: "hintuser",
      email: "hintuser@example.com",
      password: TEST_PASSWORD,
    });
    expect(reg.status).toBe(201);

    const hintLine = findCookieLine(reg, "rs_session");
    expect(hintLine).toBeDefined();
    expect(hintLine).toContain("rs_session=1");
    expect(hintLine).toContain("Path=/");
    expect(hintLine).toContain("SameSite=Lax");
    expect(hintLine).toContain("Max-Age=");
    expect(hintLine).not.toContain("HttpOnly");
    expect(hintLine).toContain("Secure");

    const token1 = extractCookieValue(reg, "rsp_refresh")!;

    // 2. Logout clears both cookies
    const out = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", `rsp_refresh=${token1}`);
    expect(out.status).toBe(200);
    expect(findCookieLine(out, "rs_session")).toMatch(/^rs_session=;/);
    expect(findCookieLine(out, "rsp_refresh")).toMatch(/^rsp_refresh=;/);

    // 3. Login sets both; logout-all clears both
    const logRes = await request(app).post("/api/v1/auth/login").send({
      email: "hintuser@example.com",
      password: TEST_PASSWORD,
    });
    expect(logRes.status).toBe(200);
    expect(extractCookieValue(logRes, "rs_session")).toBe("1");

    const outAll = await request(app)
      .post("/api/v1/auth/logout-all")
      .set("Authorization", `Bearer ${logRes.body.accessToken}`);
    expect(outAll.status).toBe(200);
    expect(findCookieLine(outAll, "rs_session")).toMatch(/^rs_session=;/);

    // 4. Refresh race (409 REFRESH_RACE) leaves cookies alone; subsequent true reuse clears both
    const log2 = await request(app).post("/api/v1/auth/login").send({
      email: "hintuser@example.com",
      password: TEST_PASSWORD,
    });
    const tA = extractCookieValue(log2, "rsp_refresh")!;
    const rot1 = await request(app).post("/api/v1/auth/refresh").set("Cookie", `rsp_refresh=${tA}`);
    expect(rot1.status).toBe(200);
    expect(extractCookieValue(rot1, "rs_session")).toBe("1");
    const tB = extractCookieValue(rot1, "rsp_refresh")!;

    // Simulate legitimate race within window while replacement is unused -> 409, no Set-Cookie clear
    const race = await request(app).post("/api/v1/auth/refresh").set("Cookie", `rsp_refresh=${tA}`);
    expect(race.status).toBe(409);
    expect(findCookieLine(race, "rs_session")).toBeUndefined();

    // Advance replacement tB -> tC, then replay tA -> reuse detected -> 401 and clears rs_session
    const rot2 = await request(app).post("/api/v1/auth/refresh").set("Cookie", `rsp_refresh=${tB}`);
    expect(rot2.status).toBe(200);
    const reuse = await request(app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", `rsp_refresh=${tA}`);
    expect(reuse.status).toBe(401);
    expect(findCookieLine(reuse, "rs_session")).toMatch(/^rs_session=;/);

    // 5. Forgot + reset password clears both cookies
    const log3 = await request(app).post("/api/v1/auth/login").send({
      email: "hintuser@example.com",
      password: TEST_PASSWORD,
    });
    expect(extractCookieValue(log3, "rs_session")).toBe("1");

    await request(app).post("/api/v1/auth/forgot-password").send({
      email: "hintuser@example.com",
    });
    const bodyText = resetLinks[resetLinks.length - 1] ?? "";
    const tokenMatch = bodyText.match(/token=([^\s]+)/);
    expect(tokenMatch?.[1]).toBeTruthy();

    const resetRes = await request(app).post("/api/v1/auth/reset-password").send({
      token: tokenMatch![1],
      password: "NewStrongPassword!2026",
    });
    expect(resetRes.status).toBe(200);
    expect(findCookieLine(resetRes, "rs_session")).toMatch(/^rs_session=;/);
  });
});
