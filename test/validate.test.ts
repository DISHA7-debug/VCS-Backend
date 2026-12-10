import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import request from "supertest";
import { createApp } from "../src/app";
import { UserModel } from "../src/db/models/User";
import { signAccessToken } from "../src/modules/auth/tokens";

describe("Task 1.4: zod request validation middleware", () => {
  const app = createApp();
  let validToken: string;

  beforeAll(() => {
    process.env.JWT_ACCESS_SECRET =
      process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    validToken = signAccessToken({
      userId: "650000000000000000000001",
      role: "user",
      tokenVersion: 0,
    });
    vi.spyOn(UserModel, "findById").mockReturnValue({
      select: () => ({
        lean: async () => ({
          _id: "650000000000000000000001",
          role: "user",
          tokenVersion: 0,
        }),
      }),
    } as never);
  });

  afterAll(() => {
    vi.restoreAllMocks();
  });

  it("rejects invalid register payload and unknown keys with 400 VALIDATION_ERROR and details", async () => {
    const res = await request(app).post("/api/v1/auth/register").send({
      username: "ab",
      email: "not-an-email",
      password: "123",
      role: "admin",
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    expect(Array.isArray(res.body.error.details)).toBe(true);
    expect(res.body.error.details.length).toBeGreaterThanOrEqual(3);
    expect(res.body.error.requestId).toBeDefined();
  });

  it("rejects invalid ObjectId params with 400 VALIDATION_ERROR", async () => {
    const res = await request(app)
      .delete("/api/v1/me/tokens/not-a-valid-objectid")
      .set("Authorization", `Bearer ${validToken}`);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    expect(res.body.error.details[0].field).toBe("id");
  });

  it("rejects unknown query params on GET /api/v1/repos", async () => {
    const res = await request(app).get("/api/v1/repos?evil=1");
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects invalid repository name and unknown body keys on POST /api/v1/repos", async () => {
    const res = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${validToken}`)
      .send({
        name: "bad repo name with spaces!",
        extraAdminFlag: true,
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects issue creation with invalid payload or unknown keys on /api/v1/repos/:owner/:name/issues", async () => {
    const res = await request(app)
      .post("/api/v1/repos/alice/alpha/issues")
      .set("Authorization", `Bearer ${validToken}`)
      .send({
        title: "",
        unexpectedKey: true,
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });
});
