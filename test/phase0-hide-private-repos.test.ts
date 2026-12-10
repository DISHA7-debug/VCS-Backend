import { describe, it, beforeAll, afterAll, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { startTestContext, type TestContext } from "./helpers/testServer";

import { UserModel as User } from "../src/db/models/User";
import { RepositoryModel as Repository } from "../src/db/models/Repository";
import { IssueModel as Issue } from "../src/db/models/Issue";
import { setMailSender } from "../src/services/mail/MailSender";

describe("Private repository visibility filtering on /api/v1 (optionalAuth + 404)", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    setMailSender({ async send() {} });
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
    const aliceReg = await ctx.request("POST", "/api/v1/auth/register", {
      body: {
        username: "alice",
        email: "alice@example.com",
        password: "AlicePassword123!",
      },
    });
    const bobReg = await ctx.request("POST", "/api/v1/auth/register", {
      body: {
        username: "bob",
        email: "bob@example.com",
        password: "BobPassword123!",
      },
    });

    await User.updateMany({}, { $set: { emailVerified: true } });

    const { accessToken: aliceToken } = aliceReg.body as { accessToken: string };
    const { accessToken: bobToken } = bobReg.body as { accessToken: string };

    const pubRepo = await ctx.request("POST", "/api/v1/repos", {
      token: aliceToken,
      body: { name: "alice-public", visibility: "public" },
    });
    const privRepo = await ctx.request("POST", "/api/v1/repos", {
      token: aliceToken,
      body: { name: "alice-secret", visibility: "private" },
    });

    assert.equal(pubRepo.status, 201);
    assert.equal(privRepo.status, 201);

    const anonAll = await ctx.request("GET", "/api/v1/repos");
    assert.equal(anonAll.status, 200);
    assert.deepEqual(
      (anonAll.body as { items: Array<{ name: string }> }).items.map((r) => r.name),
      ["alice-public"]
    );

    const bobAll = await ctx.request("GET", "/api/v1/repos", { token: bobToken });
    assert.equal(bobAll.status, 200);
    assert.deepEqual(
      (bobAll.body as { items: Array<{ name: string }> }).items.map((r) => r.name),
      ["alice-public"]
    );

    assert.equal((await ctx.request("GET", "/api/v1/repos/alice/alice-secret")).status, 404);
    assert.equal(
      (await ctx.request("GET", "/api/v1/repos/alice/alice-secret", { token: bobToken })).status,
      404
    );

    const alicePrivate = await ctx.request("GET", "/api/v1/repos/alice/alice-secret", {
      token: aliceToken,
    });
    assert.equal(alicePrivate.status, 200);
    assert.equal(
      (alicePrivate.body as { repository: { name: string } }).repository.name,
      "alice-secret"
    );

    const bobUserRepos = await ctx.request("GET", "/api/v1/users/alice/repos", {
      token: bobToken,
    });
    assert.equal(bobUserRepos.status, 200);
    assert.deepEqual(
      (bobUserRepos.body as { items: Array<{ name: string }> }).items.map((r) => r.name),
      ["alice-public"]
    );

    const aliceUserRepos = await ctx.request("GET", "/api/v1/users/alice/repos", {
      token: aliceToken,
    });
    assert.equal(aliceUserRepos.status, 200);
    assert.equal((aliceUserRepos.body as { items: unknown[] }).items.length, 2);
  });

  it("hides issues in private repositories from anonymous and non-owners (404)", async () => {
    const aliceReg = await ctx.request("POST", "/api/v1/auth/register", {
      body: {
        username: "alice",
        email: "alice@example.com",
        password: "AlicePassword123!",
      },
    });
    const bobReg = await ctx.request("POST", "/api/v1/auth/register", {
      body: {
        username: "bob",
        email: "bob@example.com",
        password: "BobPassword123!",
      },
    });

    const aliceBody = aliceReg.body as {
      user: { id: string };
      accessToken: string;
    };
    const bobBody = bobReg.body as { accessToken: string };

    const privRepo = await Repository.create({
      name: "secret-repo",
      nameLower: "secret-repo",
      visibility: "private",
      owner: aliceBody.user.id,
    });
    await Issue.create({
      repo: privRepo._id,
      number: 1,
      title: "Secret bug",
      body: "Private issue details",
      author: aliceBody.user.id,
    });

    assert.equal(
      (await ctx.request("GET", "/api/v1/repos/alice/secret-repo/issues")).status,
      404
    );
    assert.equal(
      (
        await ctx.request("GET", "/api/v1/repos/alice/secret-repo/issues/1", {
          token: bobBody.accessToken,
        })
      ).status,
      404
    );

    const aliceIssue = await ctx.request(
      "GET",
      "/api/v1/repos/alice/secret-repo/issues/1",
      { token: aliceBody.accessToken }
    );
    assert.equal(aliceIssue.status, 200);
    assert.equal(
      (aliceIssue.body as { issue: { title: string } }).issue.title,
      "Secret bug"
    );
  });
});
