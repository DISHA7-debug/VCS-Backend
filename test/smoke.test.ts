import { describe, it, expect } from "vitest";
import request from "supertest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createApp } = require("../app.js");

describe("TypeScript + Vitest + Supertest toolchain", () => {
  it("responds 200 on GET /", async () => {
    const app = createApp();
    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain("Backend is running");
  });
});
