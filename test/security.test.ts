import { describe, it, expect } from "vitest";
import request from "supertest";
import { createApp } from "../src/app";
import { createTieredLimiter } from "../src/middleware/rateLimit";
import { parseAllowedOrigins } from "../src/middleware/security";

describe("Task 1.5: Security middleware (helmet, CORS allowlist, sanitize, body limit, rate limits)", () => {
  it("sets strict helmet security headers including HSTS in production", async () => {
    const prodApp = createApp({ nodeEnv: "production", rateLimitEnabled: false });
    const res = await request(prodApp).get("/healthz");

    expect(res.status).toBe(200);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(res.headers["content-security-policy"]).toContain("default-src 'none'");
    expect(res.headers["strict-transport-security"]).toContain("max-age=31536000");
  });

  it("enforces CORS origin allowlist and never accepts wildcard *", async () => {
    expect(parseAllowedOrigins("https://app.example.com, *, http://localhost:5173")).toEqual([
      "https://app.example.com",
      "http://localhost:5173",
    ]);

    const app = createApp({
      corsOrigins: "https://app.example.com,http://localhost:5173",
      rateLimitEnabled: false,
    });

    const allowed = await request(app)
      .get("/healthz")
      .set("Origin", "https://app.example.com");
    expect(allowed.status).toBe(200);
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://app.example.com");
    expect(allowed.headers["access-control-allow-credentials"]).toBe("true");

    const denied = await request(app)
      .get("/healthz")
      .set("Origin", "https://evil.attacker.com");
    expect(denied.status).toBe(403);
    expect(denied.body.error.code).toBe("CORS_ORIGIN_DENIED");
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("rejects JSON payloads larger than 1 MB with 413 PAYLOAD_TOO_LARGE", async () => {
    const app = createApp({ rateLimitEnabled: false });
    const oversized = "a".repeat(1024 * 1024 + 1024);
    const res = await request(app)
      .post("/login")
      .set("Content-Type", "application/json")
      .send(JSON.stringify({ email: "a@b.com", password: oversized }));

    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("strips MongoDB $ operators and dotted keys from body and query without crashing Express 5", async () => {
    let seenBody: unknown;
    let seenQuery: unknown;
    const app = createApp({
      rateLimitEnabled: false,
      registerTestRoutes: (a) => {
        a.post("/test-sanitize", (req, res) => {
          seenBody = req.body;
          seenQuery = { ...req.query };
          res.status(200).json({ ok: true });
        });
      },
    });

    const res = await request(app)
      .post("/test-sanitize?safe=1&$ne=evil&a.b=dot")
      .send({
        email: { $gt: "" },
        "nested.key": "bad",
        safeField: "ok",
        arr: [{ $where: "1==1", keep: "yes" }],
      });

    expect(res.status).toBe(200);
    expect(seenBody).toEqual({
      email: {},
      safeField: "ok",
      arr: [{ keep: "yes" }],
    });
    expect(seenQuery).toEqual({ safe: "1" });
  });

  it("enforces rate limits with 429 RATE_LIMITED error envelope", async () => {
    const strictTestLimiter = createTieredLimiter({
      windowMs: 60_000,
      max: 2,
      enabled: true,
    });
    const app = createApp({
      rateLimitEnabled: false,
      registerTestRoutes: (a) => {
        a.post("/test-limited", strictTestLimiter, (_req, res) => {
          res.status(200).json({ ok: true });
        });
      },
    });

    expect((await request(app).post("/test-limited")).status).toBe(200);
    expect((await request(app).post("/test-limited")).status).toBe(200);
    const limited = await request(app)
      .post("/test-limited")
      .set("X-Request-Id", "rl-req-1");
    expect(limited.status).toBe(429);
    expect(limited.body).toEqual({
      error: {
        code: "RATE_LIMITED",
        message: "Too many requests, please try again later",
        requestId: "rl-req-1",
      },
    });
  });
});
