import { describe, it, expect } from "vitest";
import request from "supertest";
import { Writable } from "node:stream";
import { z } from "zod";
import { createApp } from "../src/app";
import { createLogger } from "../src/config/logger";
import { ApiError } from "../src/utils/apiError";

describe("Task 1.3: Error envelope, X-Request-Id, and pino redaction", () => {
  it("generates X-Request-Id on responses and preserves valid client-supplied X-Request-Id", async () => {
    const app = createApp();

    const res1 = await request(app).get("/healthz");
    expect(res1.status).toBe(200);
    expect(res1.headers["x-request-id"]).toMatch(/^[A-Za-z0-9._-]{1,64}$/);

    const res2 = await request(app).get("/healthz").set("X-Request-Id", "req-trace-123");
    expect(res2.status).toBe(200);
    expect(res2.headers["x-request-id"]).toBe("req-trace-123");

    const resUnsafe = await request(app)
      .get("/healthz")
      .set("X-Request-Id", "bad/header value with spaces");
    expect(resUnsafe.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("returns standard error envelope for 404 unknown routes", async () => {
    const app = createApp();
    const res = await request(app).get("/nonexistent-endpoint").set("X-Request-Id", "req-404");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: {
        code: "ROUTE_NOT_FOUND",
        message: "Route GET /nonexistent-endpoint not found",
        requestId: "req-404",
      },
    });
  });

  it("formats ApiError, ZodError, malformed JSON, and hides internal 500 error details", async () => {
    const app = createApp({
      registerTestRoutes: (a) => {
        a.get("/test-api-err", (_req, _res, next) => {
          next(
            ApiError.badRequest("BAD_INPUT", "Invalid query", [
              { field: "q", message: "too short" },
            ])
          );
        });
        a.get("/test-zod-err", (_req, _res, next) => {
          const parsed = z.object({ name: z.string().min(3) }).safeParse({ name: "a" });
          if (!parsed.success) next(parsed.error);
        });
        a.get("/test-crash", () => {
          throw new Error("Sensitive database connection string leak");
        });
      },
    });

    const apiErrRes = await request(app).get("/test-api-err").set("X-Request-Id", "r1");
    expect(apiErrRes.status).toBe(400);
    expect(apiErrRes.body).toEqual({
      error: {
        code: "BAD_INPUT",
        message: "Invalid query",
        details: [{ field: "q", message: "too short" }],
        requestId: "r1",
      },
    });

    const zodErrRes = await request(app).get("/test-zod-err").set("X-Request-Id", "r2");
    expect(zodErrRes.status).toBe(400);
    expect(zodErrRes.body.error.code).toBe("VALIDATION_ERROR");
    expect(zodErrRes.body.error.requestId).toBe("r2");
    expect(zodErrRes.body.error.details[0].field).toBe("name");

    const crashRes = await request(app).get("/test-crash").set("X-Request-Id", "r3");
    expect(crashRes.status).toBe(500);
    expect(crashRes.body).toEqual({
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error",
        requestId: "r3",
      },
    });

    const badJsonRes = await request(app)
      .post("/signup")
      .set("Content-Type", "application/json")
      .set("X-Request-Id", "r4")
      .send("{bad json");
    expect(badJsonRes.status).toBe(400);
    expect(badJsonRes.body.error.code).toBe("INVALID_JSON");
    expect(badJsonRes.body.error.requestId).toBe("r4");
  });

  it("redacts sensitive headers and fields in pino logs", () => {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });

    const origLevel = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = "info";
    const log = createLogger(stream);
    process.env.LOG_LEVEL = origLevel;

    log.info(
      {
        requestId: "req-log-1",
        req: {
          headers: {
            authorization: "Bearer super-secret-jwt",
            cookie: "refresh=secret-cookie",
          },
        },
        password: "MyPlainPassword123!",
        token: "rsp_secret_token",
      },
      "test log"
    );

    const output = lines.join("");
    expect(output).toContain('"requestId":"req-log-1"');
    expect(output).not.toContain("super-secret-jwt");
    expect(output).not.toContain("secret-cookie");
    expect(output).not.toContain("MyPlainPassword123!");
    expect(output).not.toContain("rsp_secret_token");
    expect(output).toContain("[REDACTED]");
  });
});
