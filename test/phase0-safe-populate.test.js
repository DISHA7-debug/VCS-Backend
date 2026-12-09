const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { startTestContext } = require("./helpers/testServer");
const User = require("../models/userModel");
const Repository = require("../models/repoModel");

describe("Phase 0.1: safe populate, password select:false, and email stripping", () => {
  let ctx;

  before(async () => {
    ctx = await startTestContext("p0_1");
  });

  after(async () => {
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
    const aliceId = signup.body.userId;
    const token = signup.body.token;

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
    const repoId = created.body.repositoryID;

    const allRes = await ctx.request("GET", "/repo/all");
    assert.equal(allRes.status, 200);
    assert.equal(allRes.body.length, 1);
    assert.equal(allRes.body[0].owner.username, "alice");
    assert.equal(allRes.body[0].owner.password, undefined);
    assert.equal(allRes.body[0].owner.email, undefined);

    const byIdRes = await ctx.request("GET", `/repo/${repoId}`);
    assert.equal(byIdRes.status, 200);
    assert.equal(byIdRes.body[0].owner.username, "alice");
    assert.equal(byIdRes.body[0].owner.password, undefined);
    assert.equal(byIdRes.body[0].owner.email, undefined);

    const byNameRes = await ctx.request("GET", "/repo/name/alice-repo");
    assert.equal(byNameRes.status, 200);
    assert.equal(byNameRes.body[0].owner.username, "alice");
    assert.equal(byNameRes.body[0].owner.password, undefined);
    assert.equal(byNameRes.body[0].owner.email, undefined);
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
    assert.ok(loginOk.body.token);
  });

  it("removes GET /allUsers and strips email & password from GET /userProfile/:id", async () => {
    const signup = await ctx.request("POST", "/signup", {
      body: {
        username: "carol",
        email: "carol@example.com",
        password: "CarolPassword123!",
      },
    });
    const carolId = signup.body.userId;

    const allUsersRes = await ctx.request("GET", "/allUsers");
    assert.equal(allUsersRes.status, 404);

    const profileRes = await ctx.request("GET", `/userProfile/${carolId}`);
    assert.equal(profileRes.status, 200);
    assert.equal(profileRes.body.username, "carol");
    assert.equal(profileRes.body.email, undefined);
    assert.equal(profileRes.body.password, undefined);
  });
});
