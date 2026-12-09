import { describe, it, beforeAll, afterAll, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { startTestContext, type TestContext } from "./helpers/testServer";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require("../models/userModel");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Repository = require("../models/repoModel");

describe("Phase 0.1: safe populate, password select:false, and email stripping", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await startTestContext("p0_1");
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), Repository.deleteMany({})]);
  });

  it("never returns password hash or email in /repo/* responses", async () => {
    const signup = await ctx.request("POST", "/signup", {
      body: {
        username: "alice",
        email: "alice@example.com",
        password: "SecretPassword123!",
      },
    });
    assert.equal(signup.status, 201);
    const { userId: aliceId, token } = signup.body as { userId: string; token: string };

    const created = await ctx.request("POST", "/repo/create", {
      token,
      body: {
        owner: aliceId,
        name: "alice-repo",
        description: "Test repo",
        visibility: true,
      },
    });
    assert.equal(created.status, 201);
    const repoId = (created.body as { repositoryID: string }).repositoryID;

    const allRes = await ctx.request("GET", "/repo/all");
    const allRepos = allRes.body as Array<{ owner: Record<string, unknown> }>;
    assert.equal(allRes.status, 200);
    assert.equal(allRepos.length, 1);
    assert.equal(allRepos[0]?.owner.username, "alice");
    assert.equal(allRepos[0]?.owner.password, undefined);
    assert.equal(allRepos[0]?.owner.email, undefined);

    const byIdRes = await ctx.request("GET", `/repo/${repoId}`);
    const byIdRepos = byIdRes.body as Array<{ owner: Record<string, unknown> }>;
    assert.equal(byIdRes.status, 200);
    assert.equal(byIdRepos[0]?.owner.username, "alice");
    assert.equal(byIdRepos[0]?.owner.password, undefined);
    assert.equal(byIdRepos[0]?.owner.email, undefined);

    const byNameRes = await ctx.request("GET", "/repo/name/alice-repo");
    const byNameRepos = byNameRes.body as Array<{ owner: Record<string, unknown> }>;
    assert.equal(byNameRes.status, 200);
    assert.equal(byNameRepos[0]?.owner.username, "alice");
    assert.equal(byNameRepos[0]?.owner.password, undefined);
    assert.equal(byNameRepos[0]?.owner.email, undefined);
  });

  it("keeps password select:false on Mongoose queries while login still works", async () => {
    await ctx.request("POST", "/signup", {
      body: {
        username: "bob",
        email: "bob@example.com",
        password: "BobPassword123!",
      },
    });

    const userDoc = await User.findOne({ username: "bob" });
    assert.equal(userDoc.password, undefined);

    const loginOk = await ctx.request("POST", "/login", {
      body: { email: "bob@example.com", password: "BobPassword123!" },
    });
    assert.equal(loginOk.status, 200);
    assert.ok((loginOk.body as { token?: string }).token);
  });

  it("removes GET /allUsers and strips email & password from GET /userProfile/:id", async () => {
    const signup = await ctx.request("POST", "/signup", {
      body: {
        username: "carol",
        email: "carol@example.com",
        password: "CarolPassword123!",
      },
    });
    const carolId = (signup.body as { userId: string }).userId;

    const allUsersRes = await ctx.request("GET", "/allUsers");
    assert.equal(allUsersRes.status, 404);

    const profileRes = await ctx.request("GET", `/userProfile/${carolId}`);
    const profile = profileRes.body as Record<string, unknown>;
    assert.equal(profileRes.status, 200);
    assert.equal(profile.username, "carol");
    assert.equal(profile.email, undefined);
    assert.equal(profile.password, undefined);
  });
});
