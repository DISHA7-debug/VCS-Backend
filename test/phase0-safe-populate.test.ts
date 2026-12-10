import { describe, it, beforeAll, afterAll, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { startTestContext, type TestContext } from "./helpers/testServer";

import { UserModel as User } from "../src/db/models/User";
import { RepositoryModel as Repository } from "../src/db/models/Repository";
import { setMailSender } from "../src/services/mail/MailSender";

describe("Safe populate, password select:false, and email stripping on /api/v1", () => {
  let ctx: TestContext;

  beforeAll(async () => {
    setMailSender({ async send() {} });
    ctx = await startTestContext("p0_1");
  });

  afterAll(async () => {
    await ctx.cleanup();
  });

  beforeEach(async () => {
    await Promise.all([User.deleteMany({}), Repository.deleteMany({})]);
  });

  it("never returns password hash or email in /api/v1/repos responses", async () => {
    const reg = await ctx.request("POST", "/api/v1/auth/register", {
      body: {
        username: "alice",
        email: "alice@example.com",
        password: "SecretPassword123!",
      },
    });
    assert.equal(reg.status, 201);
    const { accessToken: token } = reg.body as { accessToken: string };
    await User.updateOne({ username: "alice" }, { $set: { emailVerified: true } });

    const created = await ctx.request("POST", "/api/v1/repos", {
      token,
      body: {
        name: "alice-repo",
        description: "Test repo",
        visibility: "public",
      },
    });
    assert.equal(created.status, 201);

    const allRes = await ctx.request("GET", "/api/v1/repos");
    const allRepos = (allRes.body as { items: Array<{ owner: Record<string, unknown> }> })
      .items;
    assert.equal(allRes.status, 200);
    assert.equal(allRepos.length, 1);
    assert.equal(allRepos[0]?.owner.username, "alice");
    assert.equal(allRepos[0]?.owner.passwordHash, undefined);
    assert.equal(allRepos[0]?.owner.email, undefined);

    const byNameRes = await ctx.request("GET", "/api/v1/repos/alice/alice-repo");
    const repoObj = (byNameRes.body as { repository: { owner: Record<string, unknown> } })
      .repository;
    assert.equal(byNameRes.status, 200);
    assert.equal(repoObj.owner.username, "alice");
    assert.equal(repoObj.owner.passwordHash, undefined);
    assert.equal(repoObj.owner.email, undefined);
  });

  it("keeps password select:false on Mongoose queries while /api/v1/auth/login still works", async () => {
    await ctx.request("POST", "/api/v1/auth/register", {
      body: {
        username: "bob",
        email: "bob@example.com",
        password: "BobPassword123!",
      },
    });

    const userDoc = await User.findOne({ username: "bob" });
    assert.equal(userDoc?.passwordHash, undefined);

    const loginOk = await ctx.request("POST", "/api/v1/auth/login", {
      body: { email: "bob@example.com", password: "BobPassword123!" },
    });
    assert.equal(loginOk.status, 200);
    assert.ok((loginOk.body as { accessToken?: string }).accessToken);
  });

  it("returns 404 for removed legacy user/repo endpoints and strips email from GET /api/v1/users/:username", async () => {
    const reg = await ctx.request("POST", "/api/v1/auth/register", {
      body: {
        username: "carol",
        email: "carol@example.com",
        password: "CarolPassword123!",
      },
    });
    const carolId = (reg.body as { user: { id: string } }).user.id;

    assert.equal((await ctx.request("GET", "/allUsers")).status, 404);
    assert.equal((await ctx.request("GET", `/userProfile/${carolId}`)).status, 404);
    assert.equal((await ctx.request("GET", "/repo/all")).status, 404);

    const profileRes = await ctx.request("GET", "/api/v1/users/carol");
    const profile = (profileRes.body as { user: Record<string, unknown> }).user;
    assert.equal(profileRes.status, 200);
    assert.equal(profile.username, "carol");
    assert.equal(profile.email, undefined);
    assert.equal(profile.passwordHash, undefined);
  });
});
