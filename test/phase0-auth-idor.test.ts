import { describe, it, beforeAll, afterAll, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { startTestContext, type TestContext } from "./helpers/testServer";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const User = require("../models/userModel");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Repository = require("../models/repoModel");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Issue = require("../models/issueModel");

describe("Phase 0.3: write auth guard, token-derived ownership, and IDOR matrix", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    ctx = await startTestContext("p0_3");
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

  it("rejects all unauthenticated write endpoints with 401", async () => {
    const fakeId = "650000000000000000000001";
    const checks: Array<[string, string, unknown?]> = [
      ["PUT", `/updateProfile/${fakeId}`, { email: "x@example.com" }],
      ["DELETE", `/deleteProfile/${fakeId}`],
      ["POST", "/repo/create", { name: "unauth-repo" }],
      ["PUT", `/repo/update/${fakeId}`, { description: "hacked" }],
      ["PATCH", `/repo/toggle/${fakeId}`],
      ["DELETE", `/repo/delete/${fakeId}`],
      ["POST", "/issue/create", { repoId: fakeId, title: "unauth" }],
      ["PUT", `/issue/update/${fakeId}`, { title: "hacked" }],
      ["DELETE", `/issue/delete/${fakeId}`],
    ];

    for (const [method, path, body] of checks) {
      const res = await ctx.request(method, path, { body });
      assert.equal(res.status, 401, `Expected 401 for ${method} ${path}`);
    }
  });

  it("rejects alg:none forged JWTs on write endpoints", async () => {
    const header = Buffer.from(
      JSON.stringify({ alg: "none", typ: "JWT" })
    ).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({ id: "650000000000000000000001" })
    ).toString("base64url");
    const forged = `${header}.${payload}.`;

    const res = await ctx.request("POST", "/repo/create", {
      token: forged,
      body: { name: "forged-repo" },
    });
    assert.equal(res.status, 401);
  });

  it("derives owner from token on POST /repo/create and blocks IDOR across users", async () => {
    const alice = await ctx.request("POST", "/signup", {
      body: {
        username: "alice",
        email: "alice@example.com",
        password: "AlicePassword123!",
      },
    });
    const bob = await ctx.request("POST", "/signup", {
      body: {
        username: "bob",
        email: "bob@example.com",
        password: "BobPassword123!",
      },
    });

    const { userId: aliceId, token: aliceToken } = alice.body as {
      userId: string;
      token: string;
    };
    const { userId: bobId, token: bobToken } = bob.body as {
      userId: string;
      token: string;
    };

    const bobRepoRes = await ctx.request("POST", "/repo/create", {
      token: bobToken,
      body: { owner: aliceId, name: "bob-spoof-attempt", visibility: true },
    });
    assert.equal(bobRepoRes.status, 201);
    const bobRepoDoc = await Repository.findById(
      (bobRepoRes.body as { repositoryID: string }).repositoryID
    );
    assert.equal(String(bobRepoDoc.owner), String(bobId));

    const alicePubRes = await ctx.request("POST", "/repo/create", {
      token: aliceToken,
      body: { name: "alice-pub", visibility: true },
    });
    const alicePrivRes = await ctx.request("POST", "/repo/create", {
      token: aliceToken,
      body: { name: "alice-priv", visibility: false },
    });
    const alicePubId = (alicePubRes.body as { repositoryID: string }).repositoryID;
    const alicePrivId = (alicePrivRes.body as { repositoryID: string }).repositoryID;

    const aliceIssueRes = await ctx.request("POST", "/issue/create", {
      token: aliceToken,
      body: { repoId: alicePubId, title: "Alice issue", description: "Details" },
    });
    assert.equal(aliceIssueRes.status, 201);
    const aliceIssueId = (aliceIssueRes.body as { _id: string })._id;

    assert.equal(
      (
        await ctx.request("PUT", `/updateProfile/${aliceId}`, {
          token: bobToken,
          body: { email: "pwned@example.com" },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await ctx.request("DELETE", `/deleteProfile/${aliceId}`, {
          token: bobToken,
        })
      ).status,
      403
    );
    assert.equal(
      (
        await ctx.request("PUT", `/repo/update/${alicePubId}`, {
          token: bobToken,
          body: { description: "pwned" },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await ctx.request("PATCH", `/repo/toggle/${alicePubId}`, {
          token: bobToken,
        })
      ).status,
      403
    );
    assert.equal(
      (
        await ctx.request("DELETE", `/repo/delete/${alicePubId}`, {
          token: bobToken,
        })
      ).status,
      403
    );

    assert.equal(
      (
        await ctx.request("PUT", `/repo/update/${alicePrivId}`, {
          token: bobToken,
          body: { description: "pwned" },
        })
      ).status,
      404
    );
    assert.equal(
      (
        await ctx.request("POST", "/issue/create", {
          token: bobToken,
          body: { repoId: alicePrivId, title: "Probe private repo" },
        })
      ).status,
      404
    );

    assert.equal(
      (
        await ctx.request("PUT", `/issue/update/${aliceIssueId}`, {
          token: bobToken,
          body: { title: "pwned" },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await ctx.request("DELETE", `/issue/delete/${aliceIssueId}`, {
          token: bobToken,
        })
      ).status,
      403
    );

    const updateIssue = await ctx.request(
      "PUT",
      `/issue/update/${aliceIssueId}`,
      { token: aliceToken, body: { status: "closed" } }
    );
    assert.equal(updateIssue.status, 200);
    assert.equal(
      (updateIssue.body as { issue: { status: string } }).issue.status,
      "closed"
    );

    const delIssue = await ctx.request(
      "DELETE",
      `/issue/delete/${aliceIssueId}`,
      { token: aliceToken }
    );
    assert.equal(delIssue.status, 200);
    assert.equal(await Issue.findById(aliceIssueId), null);

    const toggleRepo = await ctx.request("PATCH", `/repo/toggle/${alicePubId}`, {
      token: aliceToken,
    });
    assert.equal(toggleRepo.status, 200);
    assert.equal(
      (toggleRepo.body as { repository: { visibility: boolean } }).repository
        .visibility,
      false
    );

    const delRepo = await ctx.request("DELETE", `/repo/delete/${alicePubId}`, {
      token: aliceToken,
    });
    assert.equal(delRepo.status, 200);
  });
});
