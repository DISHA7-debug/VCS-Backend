import { describe, it, beforeAll, afterAll, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { startTestContext, type TestContext } from "./helpers/testServer";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require("../models/userModel");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Repository = require("../models/repoModel");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Issue = require("../models/issueModel");

describe("Phase 0.2: private repository visibility filtering (optionalAuth + 404)", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await startTestContext("p0_2");
  });

  afterAll(async () => {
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

    const { userId: aliceId, token: aliceToken } = aliceSignup.body as {
      userId: string;
      token: string;
    };
    const { token: bobToken } = bobSignup.body as { token: string };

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
    const privId = (privRepo.body as { repositoryID: string }).repositoryID;

    const anonAll = await ctx.request("GET", "/repo/all");
    assert.equal(anonAll.status, 200);
    assert.deepEqual(
      (anonAll.body as Array<{ name: string }>).map((r) => r.name),
      ["alice-public"]
    );

    const bobAll = await ctx.request("GET", "/repo/all", { token: bobToken });
    assert.equal(bobAll.status, 200);
    assert.deepEqual(
      (bobAll.body as Array<{ name: string }>).map((r) => r.name),
      ["alice-public"]
    );

    const aliceAll = await ctx.request("GET", "/repo/all", { token: aliceToken });
    assert.equal(aliceAll.status, 200);
    assert.equal((aliceAll.body as unknown[]).length, 2);

    assert.equal((await ctx.request("GET", `/repo/${privId}`)).status, 404);
    assert.equal(
      (await ctx.request("GET", `/repo/${privId}`, { token: bobToken })).status,
      404
    );
    assert.equal(
      (await ctx.request("GET", "/repo/name/alice-secret")).status,
      404
    );
    assert.equal(
      (
        await ctx.request("GET", "/repo/name/alice-secret", {
          token: bobToken,
        })
      ).status,
      404
    );

    const aliceById = await ctx.request("GET", `/repo/${privId}`, {
      token: aliceToken,
    });
    assert.equal(aliceById.status, 200);
    assert.equal((aliceById.body as Array<{ name: string }>)[0]?.name, "alice-secret");

    const bobUserRepos = await ctx.request("GET", `/repo/user/${aliceId}`, {
      token: bobToken,
    });
    assert.equal(bobUserRepos.status, 200);
    assert.deepEqual(
      (bobUserRepos.body as { repositories: Array<{ name: string }> }).repositories.map(
        (r) => r.name
      ),
      ["alice-public"]
    );

    const aliceUserRepos = await ctx.request("GET", `/repo/user/${aliceId}`, {
      token: aliceToken,
    });
    assert.equal(aliceUserRepos.status, 200);
    assert.equal(
      (aliceUserRepos.body as { repositories: unknown[] }).repositories.length,
      2
    );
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

    const aliceBody = aliceSignup.body as { userId: string; token: string };
    const bobBody = bobSignup.body as { token: string };

    const privRepo = await Repository.create({
      name: "secret-repo",
      visibility: false,
      owner: aliceBody.userId,
    });
    const privIssue = await Issue.create({
      title: "Secret bug",
      description: "Private issue details",
      repository: privRepo._id,
    });

    const anonIssues = await ctx.request("GET", "/issue/all");
    assert.equal(anonIssues.status, 200);
    assert.equal((anonIssues.body as unknown[]).length, 0);

    const bobIssue = await ctx.request("GET", `/issue/${privIssue._id}`, {
      token: bobBody.token,
    });
    assert.equal(bobIssue.status, 404);

    const aliceIssue = await ctx.request("GET", `/issue/${privIssue._id}`, {
      token: aliceBody.token,
    });
    assert.equal(aliceIssue.status, 200);
    assert.equal((aliceIssue.body as { title: string }).title, "Secret bug");
  });
});
