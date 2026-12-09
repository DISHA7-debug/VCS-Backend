const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { startTestContext } = require("./helpers/testServer");
const User = require("../models/userModel");
const Repository = require("../models/repoModel");
const Issue = require("../models/issueModel");

describe("Phase 0.2: private repository visibility filtering (optionalAuth + 404)", () => {
  let ctx;

  before(async () => {
    ctx = await startTestContext("p0_2");
  });

  after(async () => {
    await ctx.cleanup();
  });

  beforeEach(async () => {
    await Promise.all([
      User.deleteMany({}),
      Repository.deleteMany({}),
      Issue.deleteMany({}),
    ]);
  });

  it("hides private repos from anonymous and non-owners (404) while allowing the owner", async () => {
    const aliceSignup = await ctx.request("POST", "/signup", {
      body: {
        username: "alice",
        email: "alice@example.com",
        password: "AlicePassword123!",
      },
    });
    const bobSignup = await ctx.request("POST", "/signup", {
      body: {
        username: "bob",
        email: "bob@example.com",
        password: "BobPassword123!",
      },
    });

    const aliceId = aliceSignup.body.userId;
    const aliceToken = aliceSignup.body.token;
    const bobToken = bobSignup.body.token;

    const pubRepo = await ctx.request("POST", "/repo/create", {
      token: aliceToken,
      body: { owner: aliceId, name: "alice-public", visibility: true },
    });
    const privRepo = await ctx.request("POST", "/repo/create", {
      token: aliceToken,
      body: { owner: aliceId, name: "alice-secret", visibility: false },
    });

    assert.equal(pubRepo.status, 201);
    assert.equal(privRepo.status, 201);
    const privId = privRepo.body.repositoryID;

    // Anonymous GET /repo/all sees only public repo
    const anonAll = await ctx.request("GET", "/repo/all");
    assert.equal(anonAll.status, 200);
    assert.deepEqual(
      anonAll.body.map((r) => r.name),
      ["alice-public"]
    );

    // Non-owner Bob GET /repo/all sees only public repo
    const bobAll = await ctx.request("GET", "/repo/all", { token: bobToken });
    assert.equal(bobAll.status, 200);
    assert.deepEqual(
      bobAll.body.map((r) => r.name),
      ["alice-public"]
    );

    // Owner Alice GET /repo/all sees both
    const aliceAll = await ctx.request("GET", "/repo/all", { token: aliceToken });
    assert.equal(aliceAll.status, 200);
    assert.equal(aliceAll.body.length, 2);

    // Anonymous & Bob get 404 on private repo by ID and by name
    const anonById = await ctx.request("GET", `/repo/${privId}`);
    assert.equal(anonById.status, 404);
    const bobById = await ctx.request("GET", `/repo/${privId}`, {
      token: bobToken,
    });
    assert.equal(bobById.status, 404);
    const anonByName = await ctx.request("GET", "/repo/name/alice-secret");
    assert.equal(anonByName.status, 404);
    const bobByName = await ctx.request("GET", "/repo/name/alice-secret", {
      token: bobToken,
    });
    assert.equal(bobByName.status, 404);

    // Owner Alice gets 200 on her private repo
    const aliceById = await ctx.request("GET", `/repo/${privId}`, {
      token: aliceToken,
    });
    assert.equal(aliceById.status, 200);
    assert.equal(aliceById.body[0].name, "alice-secret");

    // /repo/user/:userID hides private repos from Bob but shows them to Alice
    const bobUserRepos = await ctx.request("GET", `/repo/user/${aliceId}`, {
      token: bobToken,
    });
    assert.equal(bobUserRepos.status, 200);
    assert.deepEqual(
      bobUserRepos.body.repositories.map((r) => r.name),
      ["alice-public"]
    );

    const aliceUserRepos = await ctx.request("GET", `/repo/user/${aliceId}`, {
      token: aliceToken,
    });
    assert.equal(aliceUserRepos.status, 200);
    assert.equal(aliceUserRepos.body.repositories.length, 2);
  });

  it("hides issues in private repositories from anonymous and non-owners", async () => {
    const aliceSignup = await ctx.request("POST", "/signup", {
      body: {
        username: "alice",
        email: "alice@example.com",
        password: "AlicePassword123!",
      },
    });
    const bobSignup = await ctx.request("POST", "/signup", {
      body: {
        username: "bob",
        email: "bob@example.com",
        password: "BobPassword123!",
      },
    });

    const privRepo = await Repository.create({
      name: "secret-repo",
      visibility: false,
      owner: aliceSignup.body.userId,
    });
    const privIssue = await Issue.create({
      title: "Secret bug",
      description: "Private issue details",
      repository: privRepo._id,
    });

    const anonIssues = await ctx.request("GET", "/issue/all");
    assert.equal(anonIssues.status, 200);
    assert.equal(anonIssues.body.length, 0);

    const bobIssue = await ctx.request("GET", `/issue/${privIssue._id}`, {
      token: bobSignup.body.token,
    });
    assert.equal(bobIssue.status, 404);

    const aliceIssue = await ctx.request("GET", `/issue/${privIssue._id}`, {
      token: aliceSignup.body.token,
    });
    assert.equal(aliceIssue.status, 200);
    assert.equal(aliceIssue.body.title, "Secret bug");
  });
});
