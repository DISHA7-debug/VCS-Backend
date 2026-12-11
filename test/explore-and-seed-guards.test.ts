import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { LIMITS } from "../src/config/constants";
import { AuditLogModel } from "../src/db/models/AuditLog";
import { RepositoryModel } from "../src/db/models/Repository";
import { UserModel } from "../src/db/models/User";

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

describe("Explore public repo search safety & verified-email enforcement", () => {
  const prevRequireVerified = process.env.REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET =
      process.env.JWT_ACCESS_SECRET || "fake-test-jwt-secret-minimum-32-chars";
    process.env.REFRESH_TOKEN_PEPPER =
      process.env.REFRESH_TOKEN_PEPPER || "fake-test-pepper-minimum-32-chars";
    process.env.REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS = "true";

    await mongoose.connect(`${TEST_MONGO_URI}_explore_guards`);
    await Promise.all([
      UserModel.deleteMany({}),
      RepositoryModel.deleteMany({}),
      AuditLogModel.deleteMany({}),
    ]);

    app = createApp({ rateLimitEnabled: false });
  });

  afterAll(async () => {
    if (prevRequireVerified === undefined) {
      delete process.env.REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS;
    } else {
      process.env.REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS = prevRequireVerified;
    }
    await Promise.all([
      UserModel.deleteMany({}),
      RepositoryModel.deleteMany({}),
      AuditLogModel.deleteMany({}),
    ]);
    await mongoose.disconnect();
  });

  it("blocks unverified API users from creating public repositories via POST /api/v1/repos", async () => {
    const reg = await request(app).post("/api/v1/auth/register").send({
      username: "unverified-api-user",
      email: "unverified-api@example.com",
      password: "Strong!Password2026",
    });
    expect(reg.status).toBe(201);
    const token = reg.body.accessToken as string;

    const createPublic = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "blocked-public-repo", visibility: "public" });
    expect(createPublic.status).toBe(403);
    expect(createPublic.body.error.code).toBe("EMAIL_NOT_VERIFIED");

    // Verify they can create private repos, confirming only public creation is gated on verification
    const createPrivate = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${token}`)
      .send({ name: "allowed-private-repo", visibility: "private" });
    expect(createPrivate.status).toBe(201);
  });

  it("escapes regex payloads in Explore search, enforces limit caps & cursor pagination, and excludes private repos for anonymous visitors", async () => {
    const reg = await request(app).post("/api/v1/auth/register").send({
      username: "verified-publisher",
      email: "verified-pub@example.com",
      password: "Strong!Password2026",
    });
    expect(reg.status).toBe(201);
    const token = reg.body.accessToken as string;

    await UserModel.updateOne(
      { username: "verified-publisher" },
      { $set: { emailVerified: true } }
    );

    // Create 3 public repositories + 1 private repository with overlapping keywords
    for (const [name, description] of [
      ["alpha-hash", "Content addressing engine v1.0 (sha256)"],
      ["beta-regex", "Handles literal [brackets] and a+b*c? patterns"],
      ["gamma-store", "Immutable tree store"],
    ]) {
      const res = await request(app)
        .post("/api/v1/repos")
        .set("Authorization", `Bearer ${token}`)
        .send({ name, description, visibility: "public" });
      expect(res.status).toBe(201);
    }

    const secretPrivate = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${token}`)
      .send({
        name: "secret-internal-vault",
        description: "Hidden private repository matching alpha-hash",
        visibility: "private",
      });
    expect(secretPrivate.status).toBe(201);

    // Hostile ReDoS / invalid regex payloads must be escaped cleanly without crashing or timing out
    for (const payload of ["(.*)+", "[a-z", "(((unclosed", "^.$\\*+?()|[]{}"]) {
      const res = await request(app).get("/api/v1/repos").query({ q: payload });
      expect(res.status).toBe(200);
      expect(res.body.items).toEqual([]);
    }

    // Literal metacharacter search matches the literal description via escapeRegExp
    const literalMatch = await request(app).get("/api/v1/repos").query({ q: "[brackets]" });
    expect(literalMatch.status).toBe(200);
    expect(literalMatch.body.items.map((r: { name: string }) => r.name)).toEqual(["beta-regex"]);

    // Over-long search query (>100 chars) and limit (> PAGE_MAX_LIMIT) are rejected cleanly
    const overlongQ = await request(app)
      .get("/api/v1/repos")
      .query({ q: "a".repeat(101) });
    expect(overlongQ.status).toBe(400);

    const overLimit = await request(app)
      .get("/api/v1/repos")
      .query({ limit: LIMITS.PAGE_MAX_LIMIT + 1 });
    expect(overLimit.status).toBe(400);

    // Cursor pagination & private-repo exclusion across all pages for anonymous callers
    const page1 = await request(app).get("/api/v1/repos").query({ limit: 2 });
    expect(page1.status).toBe(200);
    expect(page1.body.items).toHaveLength(2);
    expect(typeof page1.body.nextCursor).toBe("string");

    const page2 = await request(app)
      .get("/api/v1/repos")
      .query({ limit: 2, cursor: page1.body.nextCursor });
    expect(page2.status).toBe(200);
    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.nextCursor).toBeNull();

    const allPublicNames = [...page1.body.items, ...page2.body.items].map(
      (r: { name: string; visibility: string }) => ({ name: r.name, visibility: r.visibility })
    );
    expect(allPublicNames.every((r) => r.visibility === "public")).toBe(true);
    expect(allPublicNames.map((r) => r.name)).not.toContain("secret-internal-vault");

    // Direct search for private repo name returns empty for anonymous callers
    const searchPrivate = await request(app)
      .get("/api/v1/repos")
      .query({ q: "secret-internal-vault" });
    expect(searchPrivate.status).toBe(200);
    expect(searchPrivate.body.items).toEqual([]);
  });
});
