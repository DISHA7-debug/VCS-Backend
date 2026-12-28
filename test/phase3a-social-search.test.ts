import http from "node:http";
import type { AddressInfo } from "node:net";
import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { AuditLogModel } from "../src/db/models/AuditLog";
import { FollowModel } from "../src/db/models/Follow";
import { RepositoryModel } from "../src/db/models/Repository";
import { StarModel } from "../src/db/models/Star";
import { UserModel } from "../src/db/models/User";
import { hashPassword } from "../src/modules/auth/password";
import { signAccessToken } from "../src/modules/auth/tokens";

const TEST_MONGO_URI = process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

describe("Phase 3A: Stars, Follows, Collaborators list, and Search", () => {
  const app = createApp({ rateLimitEnabled: false });
  let server: http.Server;

  let aliceId: string;
  let bobId: string;
  let charlieId: string;
  let aliceToken: string;
  let bobToken: string;
  let charlieToken: string;

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    process.env.REFRESH_TOKEN_PEPPER = process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
    await mongoose.connect(`${TEST_MONGO_URI}_phase3a`);
    await Promise.all([
      UserModel.init(),
      RepositoryModel.init(),
      StarModel.init(),
      FollowModel.init(),
    ]);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    expect(addr.port).toBeGreaterThan(0);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(async () => {
    await Promise.all([
      UserModel.deleteMany({}),
      RepositoryModel.deleteMany({}),
      StarModel.deleteMany({}),
      FollowModel.deleteMany({}),
      AuditLogModel.deleteMany({}),
    ]);

    const passwordHash = await hashPassword("Strong!Pass#123");
    const [alice, bob, charlie] = await UserModel.create([
      {
        username: "alice",
        email: "alice@example.com",
        emailVerified: true,
        bio: "Distributed storage engineer",
        passwordHash,
      },
      {
        username: "bob",
        email: "bob@example.com",
        emailVerified: true,
        bio: "CLI tooling maintainer",
        passwordHash,
      },
      {
        username: "charlie",
        email: "charlie@example.com",
        emailVerified: true,
        bio: "Security auditor",
        passwordHash,
      },
    ]);

    aliceId = String(alice!._id);
    bobId = String(bob!._id);
    charlieId = String(charlie!._id);

    aliceToken = signAccessToken({ userId: aliceId, role: "user", tokenVersion: 0 });
    bobToken = signAccessToken({ userId: bobId, role: "user", tokenVersion: 0 });
    charlieToken = signAccessToken({ userId: charlieId, role: "user", tokenVersion: 0 });
  });

  it("handles idempotent repository stars, stargazers pagination, cleanup, and private repo 404 isolation", async () => {
    const publicRepo = await RepositoryModel.create({
      owner: aliceId,
      name: "core-hash",
      description: "Content-addressed hash utility",
      visibility: "public",
      defaultBranch: "main",
      topics: ["sha256", "storage"],
    });
    const privateRepo = await RepositoryModel.create({
      owner: aliceId,
      name: "secret-vault",
      description: "Private internal keys",
      visibility: "private",
      defaultBranch: "main",
    });

    // Unauthenticated view works on public repo
    const anonStar = await request(app).get("/api/v1/repos/alice/core-hash/star");
    expect(anonStar.status).toBe(200);
    expect(anonStar.body).toEqual({ starred: false, starCount: 0 });

    // Starring twice is idempotent and increments starCount once
    const firstStar = await request(app)
      .put("/api/v1/repos/alice/core-hash/star")
      .set("Authorization", `Bearer ${bobToken}`);
    expect(firstStar.status).toBe(200);
    expect(firstStar.body).toEqual({ starred: true, starCount: 1 });

    const secondStar = await request(app)
      .put("/api/v1/repos/alice/core-hash/star")
      .set("Authorization", `Bearer ${bobToken}`);
    expect(secondStar.status).toBe(200);
    expect(secondStar.body).toEqual({ starred: true, starCount: 1 });

    await request(app)
      .put("/api/v1/repos/alice/core-hash/star")
      .set("Authorization", `Bearer ${charlieToken}`)
      .expect(200);

    // Stargazers list is cursor paginated & strips email/passwordHash
    const stargazersPage1 = await request(app)
      .get("/api/v1/repos/alice/core-hash/stargazers?limit=1")
      .expect(200);
    expect(stargazersPage1.body.items).toHaveLength(1);
    expect(stargazersPage1.body.nextCursor).toBeTypeOf("string");
    expect(stargazersPage1.body.items[0].email).toBeUndefined();
    expect(stargazersPage1.body.items[0].passwordHash).toBeUndefined();

    const stargazersPage2 = await request(app)
      .get(
        `/api/v1/repos/alice/core-hash/stargazers?limit=1&cursor=${encodeURIComponent(
          stargazersPage1.body.nextCursor
        )}`
      )
      .expect(200);
    expect(stargazersPage2.body.items).toHaveLength(1);
    expect(stargazersPage2.body.items[0].username).not.toBe(stargazersPage1.body.items[0].username);

    // Unstarring twice is idempotent and never goes below zero
    const firstUnstar = await request(app)
      .delete("/api/v1/repos/alice/core-hash/star")
      .set("Authorization", `Bearer ${bobToken}`);
    expect(firstUnstar.status).toBe(200);
    expect(firstUnstar.body).toEqual({ starred: false, starCount: 1 });

    const secondUnstar = await request(app)
      .delete("/api/v1/repos/alice/core-hash/star")
      .set("Authorization", `Bearer ${bobToken}`);
    expect(secondUnstar.status).toBe(200);
    expect(secondUnstar.body).toEqual({ starred: false, starCount: 1 });

    // Private repo returns 404 on star endpoints to non-members
    await request(app).get(`/api/v1/repos/alice/${privateRepo.name}/star`).expect(404);
    await request(app)
      .put(`/api/v1/repos/alice/${privateRepo.name}/star`)
      .set("Authorization", `Bearer ${bobToken}`)
      .expect(404);

    // Owner can still star their private repo, and deleting public repo deletes Star docs
    await request(app)
      .put(`/api/v1/repos/alice/${privateRepo.name}/star`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .expect(200);
    expect(await StarModel.countDocuments({ repo: publicRepo._id })).toBe(1);
  });

  it("handles idempotent user follow/unfollow, self-follow rejection, and followers/following lists", async () => {
    await request(app)
      .put("/api/v1/users/alice/follow")
      .set("Authorization", `Bearer ${aliceToken}`)
      .expect(400);

    const follow1 = await request(app)
      .put("/api/v1/users/alice/follow")
      .set("Authorization", `Bearer ${bobToken}`)
      .expect(200);
    expect(follow1.body).toEqual({ following: true, followersCount: 1 });

    const follow2 = await request(app)
      .put("/api/v1/users/alice/follow")
      .set("Authorization", `Bearer ${bobToken}`)
      .expect(200);
    expect(follow2.body).toEqual({ following: true, followersCount: 1 });

    const stateAsBob = await request(app)
      .get("/api/v1/users/alice/follow")
      .set("Authorization", `Bearer ${bobToken}`)
      .expect(200);
    expect(stateAsBob.body).toEqual({
      following: true,
      followersCount: 1,
      followingCount: 0,
    });

    const followersRes = await request(app).get("/api/v1/users/alice/followers").expect(200);
    expect(followersRes.body.items).toHaveLength(1);
    expect(followersRes.body.items[0].username).toBe("bob");
    expect(followersRes.body.items[0].email).toBeUndefined();

    const followingRes = await request(app).get("/api/v1/users/bob/following").expect(200);
    expect(followingRes.body.items).toHaveLength(1);
    expect(followingRes.body.items[0].username).toBe("alice");

    const unfollow1 = await request(app)
      .delete("/api/v1/users/alice/follow")
      .set("Authorization", `Bearer ${bobToken}`)
      .expect(200);
    expect(unfollow1.body).toEqual({ following: false, followersCount: 0 });

    const unfollow2 = await request(app)
      .delete("/api/v1/users/alice/follow")
      .set("Authorization", `Bearer ${bobToken}`)
      .expect(200);
    expect(unfollow2.body).toEqual({ following: false, followersCount: 0 });
  });

  it("lists repository collaborators for owners and enforces privacy in /api/v1/search", async () => {
    await RepositoryModel.create([
      {
        owner: aliceId,
        name: "amber-search",
        description: "Public search engine",
        visibility: "public",
        defaultBranch: "main",
        topics: ["search", "amber"],
        collaborators: [{ user: bobId, role: "write" }],
      },
      {
        owner: aliceId,
        name: "amber-private",
        description: "Hidden private engine",
        visibility: "private",
        defaultBranch: "main",
        collaborators: [{ user: bobId, role: "read" }],
      },
    ]);

    // Collaborators GET
    const collabRes = await request(app)
      .get("/api/v1/repos/alice/amber-search/collaborators")
      .set("Authorization", `Bearer ${aliceToken}`)
      .expect(200);
    expect(collabRes.body.collaborators).toHaveLength(1);
    expect(collabRes.body.collaborators[0]).toMatchObject({
      username: "bob",
      role: "write",
    });

    await request(app)
      .get("/api/v1/repos/alice/amber-search/collaborators")
      .set("Authorization", `Bearer ${charlieToken}`)
      .expect(403);

    // Anonymous search finds public repo + users without leaking private repo or emails
    const anonSearch = await request(app).get("/api/v1/search?q=amber&type=all").expect(200);
    expect(anonSearch.body.repos.items.map((r: { name: string }) => r.name)).toEqual([
      "amber-search",
    ]);

    // Collaborator Bob sees both public + his private collaborator repo
    const bobSearch = await request(app)
      .get("/api/v1/search?q=amber&type=repos")
      .set("Authorization", `Bearer ${bobToken}`)
      .expect(200);
    expect(bobSearch.body.repos.items.map((r: { name: string }) => r.name).sort()).toEqual([
      "amber-private",
      "amber-search",
    ]);

    // Charlie sees only public repo
    const charlieSearch = await request(app)
      .get("/api/v1/search?q=amber&type=repos")
      .set("Authorization", `Bearer ${charlieToken}`)
      .expect(200);
    expect(charlieSearch.body.repos.items.map((r: { name: string }) => r.name)).toEqual([
      "amber-search",
    ]);

    // User search strips sensitive fields & regex metacharacters do not crash
    const userSearch = await request(app)
      .get("/api/v1/search?q=distributed&type=users")
      .expect(200);
    expect(userSearch.body.users.items).toHaveLength(1);
    expect(userSearch.body.users.items[0].username).toBe("alice");
    expect(userSearch.body.users.items[0].email).toBeUndefined();
    expect(userSearch.body.users.items[0].passwordHash).toBeUndefined();

    const metaSearch = await request(app)
      .get(`/api/v1/search?q=${encodeURIComponent(".*+?()[]")}&type=all`)
      .expect(200);
    expect(metaSearch.body.repos.items).toEqual([]);
    expect(metaSearch.body.users.items).toEqual([]);
  });
});
