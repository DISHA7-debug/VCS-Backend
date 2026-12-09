import { describe, it, expect } from "vitest";
import request from "supertest";
import { createApp } from "../src/app";

describe("TypeScript + Vitest + Supertest toolchain", () => {
  it("responds 200 on GET / and GET /healthz", async () => {
    const app = createApp();
    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain("Backend is running");

    const healthRes = await request(app).get("/healthz");
    expect(healthRes.status).toBe(200);
    expect(healthRes.body).toEqual({ status: "ok" });
  });
});
