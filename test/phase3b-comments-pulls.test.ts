import { hashBlob, hashCommit, hashTree } from "@reposphere/core";
import http from "node:http";
import type { AddressInfo } from "node:net";
import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { AuditLogModel } from "../src/db/models/AuditLog";
import { BranchModel } from "../src/db/models/Branch";
import { CommitModel } from "../src/db/models/Commit";
import { IssueModel } from "../src/db/models/Issue";
import { IssueCommentModel } from "../src/db/models/IssueComment";
import { PullRequestModel } from "../src/db/models/PullRequest";
import { RepositoryModel } from "../src/db/models/Repository";
import { UserModel } from "../src/db/models/User";
import { hashPassword } from "../src/modules/auth/password";
import { signAccessToken } from "../src/modules/auth/tokens";

const TEST_MONGO_URI = process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

function makeCommitRecord(
  repoId: string,
  userId: string,
  username: string,
  content: string,
  parents: string[],
  timestampSeconds: number
) {
  const bytes = Buffer.from(content, "utf8");
  const blobHash = hashBlob(bytes);
  const tree = [{ path: "file.txt", mode: "100644" as const, blob: blobHash, size: bytes.length }];
  const treeHash = hashTree(tree);
  const hash = hashCommit({
    treeHash,
    parents,
    authorName: username,
    authorEmail: `${username}@example.com`,
    timestampSeconds,
    message: `commit: ${content}`,
  });

  return {
    repo: repoId,
    hash,
    parents,
    treeHash,
    tree,
    author: {
      user: userId,
      name: username,
      email: `${username}@example.com`,
      timestampSeconds,
    },
    message: `commit: ${content}`,
    committedAt: new Date(timestampSeconds * 1000),
  };
}

describe("Phase 3B: Issue comments and Pull Requests with fast-forward merge", () => {
  const app = createApp({ rateLimitEnabled: false });
  let server: http.Server;

  let aliceId: string;
  let bobId: string;
  let aliceToken: string;
  let bobToken: string;
  let publicRepoId: string;
  let privateRepoId: string;

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    process.env.REFRESH_TOKEN_PEPPER = process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
    await mongoose.connect(`${TEST_MONGO_URI}_phase3b`);
    await Promise.all([
      UserModel.init(),
      RepositoryModel.init(),
      BranchModel.init(),
      CommitModel.init(),
      IssueModel.init(),
      IssueCommentModel.init(),
      PullRequestModel.init(),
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
      BranchModel.deleteMany({}),
      CommitModel.deleteMany({}),
      IssueModel.deleteMany({}),
      IssueCommentModel.deleteMany({}),
      PullRequestModel.deleteMany({}),
      AuditLogModel.deleteMany({}),
    ]);

    const passwordHash = await hashPassword("Strong!Pass#123");
    const [alice, bob] = await UserModel.create([
      {
        username: "alice",
        email: "alice@example.com",
        emailVerified: true,
        passwordHash,
      },
      {
        username: "bob",
        email: "bob@example.com",
        emailVerified: true,
        passwordHash,
      },
    ]);

    aliceId = String(alice!._id);
    bobId = String(bob!._id);
    aliceToken = signAccessToken({ userId: aliceId, role: "user", tokenVersion: 0 });
    bobToken = signAccessToken({ userId: bobId, role: "user", tokenVersion: 0 });

    const [pubRepo, privRepo] = await RepositoryModel.create([
      {
        owner: aliceId,
        name: "engine",
        description: "Core VCS engine",
        visibility: "public",
        defaultBranch: "main",
      },
      {
        owner: aliceId,
        name: "hidden-engine",
        description: "Private repo",
        visibility: "private",
        defaultBranch: "main",
      },
    ]);
    publicRepoId = String(pubRepo!._id);
    privateRepoId = String(privRepo!._id);
  });

  it("creates, paginates, deletes issue comments and updates issue labels cleanly", async () => {
    const createIssue = await request(app)
      .post("/api/v1/repos/alice/engine/issues")
      .set("Authorization", `Bearer ${bobToken}`)
      .send({ title: "Track blob retries", body: "Add regression spec", labels: ["bug"] })
      .expect(201);
    expect(createIssue.body.issue.labels).toEqual(["bug"]);

    const patchLabels = await request(app)
      .patch("/api/v1/repos/alice/engine/issues/1")
      .set("Authorization", `Bearer ${bobToken}`)
      .send({ labels: ["bug", "storage"], assignees: [aliceId] })
      .expect(200);
    expect(patchLabels.body.issue.labels).toEqual(["bug", "storage"]);
    expect(patchLabels.body.issue.assignees).toEqual([aliceId]);

    const c1 = await request(app)
      .post("/api/v1/repos/alice/engine/issues/1/comments")
      .set("Authorization", `Bearer ${bobToken}`)
      .send({ body: "First comment from contributor" })
      .expect(201);

    const c2 = await request(app)
      .post("/api/v1/repos/alice/engine/issues/1/comments")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ body: "Second comment from maintainer" })
      .expect(201);

    const page1 = await request(app)
      .get("/api/v1/repos/alice/engine/issues/1/comments?limit=1")
      .expect(200);
    expect(page1.body.items).toHaveLength(1);
    expect(page1.body.items[0].body).toBe("First comment from contributor");
    expect(page1.body.nextCursor).toBeTypeOf("string");

    const page2 = await request(app)
      .get(
        `/api/v1/repos/alice/engine/issues/1/comments?limit=1&cursor=${encodeURIComponent(
          page1.body.nextCursor
        )}`
      )
      .expect(200);
    expect(page2.body.items).toHaveLength(1);
    expect(page2.body.items[0].body).toBe("Second comment from maintainer");

    // Non-author non-maintainer cannot delete maintainer's comment
    await request(app)
      .delete(`/api/v1/repos/alice/engine/issues/1/comments/${c2.body.comment.id}`)
      .set("Authorization", `Bearer ${bobToken}`)
      .expect(403);

    // Author can delete their own comment
    await request(app)
      .delete(`/api/v1/repos/alice/engine/issues/1/comments/${c1.body.comment.id}`)
      .set("Authorization", `Bearer ${bobToken}`)
      .expect(200);

    // Deleting issue cleans remaining comments
    await request(app)
      .delete("/api/v1/repos/alice/engine/issues/1")
      .set("Authorization", `Bearer ${aliceToken}`)
      .expect(200);
    expect(await IssueCommentModel.countDocuments({ repo: publicRepoId })).toBe(0);
  });

  it("supports pull request creation, fast-forward merge, RBAC, and rejects diverged non-fast-forward merges", async () => {
    const baseCommit = makeCommitRecord(publicRepoId, aliceId, "alice", "base v1", [], 1765500000);
    const featCommit = makeCommitRecord(
      publicRepoId,
      aliceId,
      "alice",
      "feature v2",
      [baseCommit.hash],
      1765500060
    );
    const divergedCommit = makeCommitRecord(
      publicRepoId,
      aliceId,
      "alice",
      "diverged v2b",
      [baseCommit.hash],
      1765500120
    );
    await CommitModel.create([baseCommit, featCommit, divergedCommit]);
    await BranchModel.create([
      { repo: publicRepoId, name: "main", head: baseCommit.hash },
      { repo: publicRepoId, name: "feat-ff", head: featCommit.hash },
      { repo: publicRepoId, name: "diverged", head: divergedCommit.hash },
    ]);

    // Same-branch PR rejected
    await request(app)
      .post("/api/v1/repos/alice/engine/pulls")
      .set("Authorization", `Bearer ${bobToken}`)
      .send({
        title: "Bad same branch",
        sourceBranch: "main",
        targetBranch: "main",
      })
      .expect(400);

    // Signed-in contributor opens PR #1 (feat-ff -> main)
    const createPr = await request(app)
      .post("/api/v1/repos/alice/engine/pulls")
      .set("Authorization", `Bearer ${bobToken}`)
      .send({
        title: "Add feature v2",
        body: "Clean fast-forward PR",
        sourceBranch: "feat-ff",
        targetBranch: "main",
      })
      .expect(201);
    expect(createPr.body.pullRequest.number).toBe(1);
    expect(createPr.body.pullRequest.state).toBe("open");

    const detailRes = await request(app).get("/api/v1/repos/alice/engine/pulls/1").expect(200);
    expect(detailRes.body.fastForwardable).toBe(true);

    // Contributor cannot merge PR (403)
    await request(app)
      .post("/api/v1/repos/alice/engine/pulls/1/merge")
      .set("Authorization", `Bearer ${bobToken}`)
      .expect(403);

    // Owner merges PR #1 cleanly -> main advances to featCommit.hash
    const mergedRes = await request(app)
      .post("/api/v1/repos/alice/engine/pulls/1/merge")
      .set("Authorization", `Bearer ${aliceToken}`)
      .expect(200);
    expect(mergedRes.body.pullRequest.state).toBe("merged");
    expect(mergedRes.body.pullRequest.headHash).toBe(featCommit.hash);

    const updatedMain = await BranchModel.findOne({ repo: publicRepoId, name: "main" }).lean();
    expect(updatedMain?.head).toBe(featCommit.hash);

    // Re-merging merged PR fails with 409
    await request(app)
      .post("/api/v1/repos/alice/engine/pulls/1/merge")
      .set("Authorization", `Bearer ${aliceToken}`)
      .expect(409);

    // Open PR #2 (diverged -> main), where main is now at featCommit (NOT ancestor of divergedCommit)
    const pr2 = await request(app)
      .post("/api/v1/repos/alice/engine/pulls")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        title: "Diverged branch PR",
        sourceBranch: "diverged",
        targetBranch: "main",
      })
      .expect(201);
    expect(pr2.body.pullRequest.number).toBe(2);

    const pr2Detail = await request(app).get("/api/v1/repos/alice/engine/pulls/2").expect(200);
    expect(pr2Detail.body.fastForwardable).toBe(false);

    // Non-fast-forward merge rejected with 409 and main head stays untouched
    const conflictRes = await request(app)
      .post("/api/v1/repos/alice/engine/pulls/2/merge")
      .set("Authorization", `Bearer ${aliceToken}`)
      .expect(409);
    expect(conflictRes.body.error.code).toBe("NON_FAST_FORWARD");

    const mainAfterConflict = await BranchModel.findOne({
      repo: publicRepoId,
      name: "main",
    }).lean();
    expect(mainAfterConflict?.head).toBe(featCommit.hash);

    // Private repo hides PRs as 404
    expect(privateRepoId).toBeTruthy();
    await request(app)
      .get("/api/v1/repos/alice/hidden-engine/pulls")
      .set("Authorization", `Bearer ${bobToken}`)
      .expect(404);
  });
});
