import { describe, it, expect, beforeAll, afterAll } from "vitest";
import request from "supertest";
import jwt from "jsonwebtoken";
import { createApp } from "../src/app";

describe("Task 1.4: zod request validation middleware", () => {
  const app = createApp();
  let validToken: string;

  beforeAll(() => {
    process.env.JWT_ACCESS_SECRET =
      process.env.JWT_ACCESS_SECRET || "0123456789abcdef0123456789abcdef";
    validToken = jwt.sign(
      { id: "650000000000000000000001" },
      process.env.JWT_ACCESS_SECRET,
      { algorithm: "HS256", expiresIn: "15m" }
    );
  });

  afterAll(() => {
    // no DB opened in schema validation tests
  });

  it("rejects invalid signup payload and unknown keys with 400 VALIDATION_ERROR and details", async () => {
    const res = await request(app).post("/signup").send({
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
    const res = await request(app).get("/repo/not-a-valid-objectid");
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    expect(res.body.error.details[0].field).toBe("id");
  });

  it("rejects unknown query params on GET /repo/all", async () => {
    const res = await request(app).get("/repo/all?evil=1");
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects invalid repository name and unknown body keys on POST /repo/create", async () => {
    const res = await request(app)
      .post("/repo/create")
      .set("Authorization", `Bearer ${validToken}`)
      .send({
        name: "bad repo name with spaces!",
        extraAdminFlag: true,
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("rejects issue creation missing repoId or with invalid status", async () => {
    const res = await request(app)
      .post("/issue/create")
      .set("Authorization", `Bearer ${validToken}`)
      .send({
        title: "Valid title",
        status: "invalid-state",
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });
});
