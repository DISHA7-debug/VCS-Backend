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

describe("Production cookie domain scoping and TRUST_PROXY behavior", () => {
  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET =
      process.env.JWT_ACCESS_SECRET || "fake-test-jwt-secret-minimum-32-chars";
    process.env.REFRESH_TOKEN_PEPPER =
      process.env.REFRESH_TOKEN_PEPPER || "fake-test-pepper-minimum-32-chars";
    process.env.S3_BUCKET = process.env.S3_BUCKET || "reposphere-local";
    process.env.S3_REGION = process.env.S3_REGION || "us-east-1";

    setMailSender({ async send() {} });
    await mongoose.connect(`${TEST_MONGO_URI}_prod_cookie_proxy`);
  });

  afterAll(async () => {
    delete process.env.COOKIE_DOMAIN;
    delete process.env.TRUST_PROXY;
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  afterEach(async () => {
    delete process.env.COOKIE_DOMAIN;
    delete process.env.TRUST_PROXY;
    await Promise.all([
      UserModel.deleteMany({}),
      RefreshTokenModel.deleteMany({}),
      AuditLogModel.deleteMany({}),
    ]);
  });

  it("applies COOKIE_DOMAIN only to rs_session while keeping rsp_refresh host-only", async () => {
    process.env.COOKIE_DOMAIN = ".reposphere.example";
    const app = createApp({ rateLimitEnabled: false });

    const reg = await request(app).post("/api/v1/auth/register").send({
      username: "produser1",
      email: "produser1@example.com",
      password: TEST_PASSWORD,
    });
    expect(reg.status).toBe(201);

    const refreshCookie = findCookieLine(reg, "rsp_refresh");
    const sessionHintCookie = findCookieLine(reg, "rs_session");

    expect(refreshCookie).toBeTruthy();
    expect(refreshCookie).toContain("HttpOnly");
    expect(refreshCookie).toContain("Path=/api/v1/auth");
    expect(refreshCookie).not.toMatch(/Domain=/i);

    expect(sessionHintCookie).toBeTruthy();
    expect(sessionHintCookie).not.toContain("HttpOnly");
    expect(sessionHintCookie).toContain("Path=/");
    expect(sessionHintCookie).toMatch(/Domain=\.?reposphere\.example/i);

    const refreshToken = refreshCookie!.slice("rsp_refresh=".length).split(";")[0]!;
    const logout = await request(app)
      .post("/api/v1/auth/logout")
      .set("Cookie", `rsp_refresh=${refreshToken}`);
    expect(logout.status).toBe(200);

    const clearedRefresh = findCookieLine(logout, "rsp_refresh");
    const clearedSessionHint = findCookieLine(logout, "rs_session");
    expect(clearedRefresh).toBeTruthy();
    expect(clearedRefresh).not.toMatch(/Domain=/i);
    expect(clearedSessionHint).toBeTruthy();
    expect(clearedSessionHint).toMatch(/Domain=\.?reposphere\.example/i);
  });

  it("keeps localhost dev behavior unchanged when COOKIE_DOMAIN is unset", async () => {
    delete process.env.COOKIE_DOMAIN;
    const app = createApp({ rateLimitEnabled: false });

    const reg = await request(app).post("/api/v1/auth/register").send({
      username: "devuser1",
      email: "devuser1@example.com",
      password: TEST_PASSWORD,
    });
    expect(reg.status).toBe(201);

    const refreshCookie = findCookieLine(reg, "rsp_refresh");
    const sessionHintCookie = findCookieLine(reg, "rs_session");

    expect(refreshCookie).toBeTruthy();
    expect(refreshCookie).not.toMatch(/Domain=/i);
    expect(sessionHintCookie).toBeTruthy();
    expect(sessionHintCookie).not.toMatch(/Domain=/i);
  });

  it("ignores X-Forwarded-For by default (TRUST_PROXY off) so spoofed headers share the socket IP", async () => {
    delete process.env.TRUST_PROXY;
    const app = createApp({
      rateLimitEnabled: true,
      registerTestRoutes: (instance) => {
        instance.get("/api/v1/test-ip", (req, res) => {
          res.status(200).json({ ip: req.ip });
        });
      },
    });

    const ipRes = await request(app).get("/api/v1/test-ip").set("X-Forwarded-For", "203.0.113.10");
    expect(ipRes.status).toBe(200);
    expect(ipRes.body.ip).not.toBe("203.0.113.10");

    // Exhaust the 10-request IP strict limiter while spoofing X-Forwarded-For for client A
    for (let i = 0; i < 10; i += 1) {
      const res = await request(app)
        .post("/api/v1/auth/login")
        .set("X-Forwarded-For", "203.0.113.10")
        .send({ email: `nobody${i}@example.com`, password: TEST_PASSWORD });
      expect(res.status).toBe(401);
    }

    // With TRUST_PROXY off, another forwarded IP still shares the socket IP bucket -> 429
    const blocked = await request(app)
      .post("/api/v1/auth/login")
      .set("X-Forwarded-For", "203.0.113.11")
      .send({ email: "nobody-other@example.com", password: TEST_PASSWORD });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("RATE_LIMITED");
  });

  it("tracks distinct client IPs from X-Forwarded-For when TRUST_PROXY=1 is configured", async () => {
    process.env.TRUST_PROXY = "1";
    const app = createApp({
      rateLimitEnabled: true,
      registerTestRoutes: (instance) => {
        instance.get("/api/v1/test-ip", (req, res) => {
          res.status(200).json({ ip: req.ip });
        });
      },
    });

    const ipRes = await request(app).get("/api/v1/test-ip").set("X-Forwarded-For", "203.0.113.20");
    expect(ipRes.status).toBe(200);
    expect(ipRes.body.ip).toBe("203.0.113.20");

    // Exhaust client A (203.0.113.20)
    for (let i = 0; i < 10; i += 1) {
      const res = await request(app)
        .post("/api/v1/auth/login")
        .set("X-Forwarded-For", "203.0.113.20")
        .send({ email: `clienta-${i}@example.com`, password: TEST_PASSWORD });
      expect(res.status).toBe(401);
    }

    const blockedA = await request(app)
      .post("/api/v1/auth/login")
      .set("X-Forwarded-For", "203.0.113.20")
      .send({ email: "clienta-11@example.com", password: TEST_PASSWORD });
    expect(blockedA.status).toBe(429);

    // Client B (203.0.113.21) keeps its own independent rate-limit bucket
    const allowedB = await request(app)
      .post("/api/v1/auth/login")
      .set("X-Forwarded-For", "203.0.113.21")
      .send({ email: "clientb-1@example.com", password: TEST_PASSWORD });
    expect(allowedB.status).toBe(401);
  });
});
