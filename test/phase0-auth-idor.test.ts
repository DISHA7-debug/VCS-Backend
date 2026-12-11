import { describe, it, beforeAll, afterAll, beforeEach } from "vitest";
import assert from "node:assert/strict";
import { startTestContext, type TestContext } from "./helpers/testServer";
import {
  buildIsolatedBucketName,
  destroyTestBucket,
  ensureTestBucket,
  getTestMinioConfig,
} from "./helpers/minioBucket";

import { UserModel as User } from "../src/db/models/User";
import { RepositoryModel as Repository } from "../src/db/models/Repository";
import { IssueModel as Issue } from "../src/db/models/Issue";
import { setMailSender } from "../src/services/mail/MailSender";

const MINIO_BUCKET = buildIsolatedBucketName("p0-auth-idor");

describe("Write auth guard, token-derived ownership, and IDOR matrix on /api/v1", () => {
  let ctx: TestContext;
  const prevBucket = process.env.S3_BUCKET;

  beforeAll(async () => {
    const cfg = getTestMinioConfig();
    process.env.S3_ENDPOINT = cfg.endpoint;
    process.env.S3_REGION = cfg.region;
    process.env.S3_BUCKET = MINIO_BUCKET;
    process.env.AWS_ACCESS_KEY_ID = cfg.accessKeyId;
    process.env.AWS_SECRET_ACCESS_KEY = cfg.secretAccessKey;
    await ensureTestBucket(MINIO_BUCKET, cfg);
    setMailSender({ async send() {} });
    ctx = await startTestContext("p0_3");
  });

  afterAll(async () => {
    await destroyTestBucket(MINIO_BUCKET, getTestMinioConfig());
    if (prevBucket === undefined) delete process.env.S3_BUCKET;
    else process.env.S3_BUCKET = prevBucket;
    await ctx.cleanup();
  });

  beforeEach(async () => {
    await Promise.all([
      User.deleteMany({}),
      Repository.deleteMany({}),
      Issue.deleteMany({}),
    ]);
  });

  it("rejects all unauthenticated /api/v1 write endpoints with 401", async () => {
    const checks: Array<[string, string, unknown?]> = [
      ["PATCH", "/api/v1/me", { bio: "hacked" }],
      ["POST", "/api/v1/repos", { name: "unauth-repo" }],
      ["PATCH", "/api/v1/repos/alice/repo", { description: "hacked" }],
      ["DELETE", "/api/v1/repos/alice/repo"],
      ["POST", "/api/v1/repos/alice/repo/issues", { title: "unauth" }],
      ["PATCH", "/api/v1/repos/alice/repo/issues/1", { title: "hacked" }],
      ["DELETE", "/api/v1/repos/alice/repo/issues/1"],
    ];

    for (const [method, reqPath, body] of checks) {
      const res = await ctx.request(method, reqPath, { body });
      assert.equal(res.status, 401, `Expected 401 for ${method} ${reqPath}`);
    }
  });

  it("rejects alg:none forged JWTs on /api/v1 write endpoints", async () => {
    const header = Buffer.from(
      JSON.stringify({ alg: "none", typ: "JWT" })
    ).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({ sub: "650000000000000000000001" })
    ).toString("base64url");
    const forged = `${header}.${payload}.`;

    const res = await ctx.request("POST", "/api/v1/repos", {
      token: forged,
      body: { name: "forged-repo" },
    });
    assert.equal(res.status, 401);
  });

  it("derives owner from token and blocks cross-user IDOR on /api/v1 repos and issues", async () => {
    const alice = await ctx.request("POST", "/api/v1/auth/register", {
      body: {
        username: "alice",
        email: "alice@example.com",
        password: "AlicePassword123!",
      },
    });
    const bob = await ctx.request("POST", "/api/v1/auth/register", {
      body: {
        username: "bob",
        email: "bob@example.com",
        password: "BobPassword123!",
      },
    });

    await User.updateMany({}, { $set: { emailVerified: true } });

    const { accessToken: aliceToken } = alice.body as { accessToken: string };
    const { user: bobUser, accessToken: bobToken } = bob.body as {
      user: { id: string };
      accessToken: string;
    };

    const bobRepoRes = await ctx.request("POST", "/api/v1/repos", {
      token: bobToken,
      body: { name: "bob-owned", visibility: "public" },
    });
    assert.equal(bobRepoRes.status, 201);
    const bobRepoDoc = await Repository.findById(
      (bobRepoRes.body as { repository: { id: string } }).repository.id
    );
    assert.equal(String(bobRepoDoc?.owner), String(bobUser.id));

    assert.equal(
      (
        await ctx.request("POST", "/api/v1/repos", {
          token: aliceToken,
          body: { name: "alice-pub", visibility: "public" },
        })
      ).status,
      201
    );
    assert.equal(
      (
        await ctx.request("POST", "/api/v1/repos", {
          token: aliceToken,
          body: { name: "alice-priv", visibility: "private" },
        })
      ).status,
      201
    );

    const aliceIssueRes = await ctx.request(
      "POST",
      "/api/v1/repos/alice/alice-pub/issues",
      {
        token: aliceToken,
        body: { title: "Alice issue", body: "Details" },
      }
    );
    assert.equal(aliceIssueRes.status, 201);
    const aliceIssueId = (aliceIssueRes.body as { issue: { id: string } }).issue.id;

    assert.equal(
      (
        await ctx.request("PATCH", "/api/v1/repos/alice/alice-pub", {
          token: bobToken,
          body: { description: "pwned" },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await ctx.request("DELETE", "/api/v1/repos/alice/alice-pub", {
          token: bobToken,
        })
      ).status,
      403
    );

    assert.equal(
      (
        await ctx.request("PATCH", "/api/v1/repos/alice/alice-priv", {
          token: bobToken,
          body: { description: "pwned" },
        })
      ).status,
      404
    );
    assert.equal(
      (
        await ctx.request("POST", "/api/v1/repos/alice/alice-priv/issues", {
          token: bobToken,
          body: { title: "Probe private repo" },
        })
      ).status,
      404
    );

    assert.equal(
      (
        await ctx.request("PATCH", "/api/v1/repos/alice/alice-pub/issues/1", {
          token: bobToken,
          body: { title: "pwned" },
        })
      ).status,
      403
    );
    assert.equal(
      (
        await ctx.request("DELETE", "/api/v1/repos/alice/alice-pub/issues/1", {
          token: bobToken,
        })
      ).status,
      403
    );

    const updateIssue = await ctx.request(
      "PATCH",
      "/api/v1/repos/alice/alice-pub/issues/1",
      { token: aliceToken, body: { state: "closed" } }
    );
    assert.equal(updateIssue.status, 200);
    assert.equal(
      (updateIssue.body as { issue: { state: string } }).issue.state,
      "closed"
    );

    const delIssue = await ctx.request(
      "DELETE",
      "/api/v1/repos/alice/alice-pub/issues/1",
      { token: aliceToken }
    );
    assert.equal(delIssue.status, 200);
    assert.equal(await Issue.findById(aliceIssueId), null);

    const toggleRepo = await ctx.request(
      "PATCH",
      "/api/v1/repos/alice/alice-pub",
      { token: aliceToken, body: { visibility: "private" } }
    );
    assert.equal(toggleRepo.status, 200);
    assert.equal(
      (toggleRepo.body as { repository: { visibility: string } }).repository
        .visibility,
      "private"
    );

    const delRepo = await ctx.request(
      "DELETE",
      "/api/v1/repos/alice/alice-pub",
      { token: aliceToken }
    );
    assert.equal(delRepo.status, 200);
  });
});
