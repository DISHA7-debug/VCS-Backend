import {
  MAX_FILES_PER_COMMIT,
  hashBlob,
  hashCommit,
  hashTree,
  type TreeEntry,
} from "@reposphere/core";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import mongoose from "mongoose";
import { BranchModel } from "../src/db/models/Branch";
import { CommitModel } from "../src/db/models/Commit";
import { RepositoryModel } from "../src/db/models/Repository";
import { UserModel } from "../src/db/models/User";
import {
  insertCommitsIdempotently,
  verifyAndNormalizeCommit,
} from "../src/modules/vcs/commit.service";
import {
  createRepoBranch,
  deleteRepoBranch,
  updateBranchHeadOptimistic,
  validateBranchName,
} from "../src/modules/vcs/branch.service";

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

function makeSignedCommit(params: {
  entries: TreeEntry[];
  parents?: string[];
  message?: string;
  timestampSeconds?: number;
}) {
  const treeHash = hashTree(params.entries);
  const author = {
    name: "Alice",
    email: "alice@example.com",
    timestampSeconds: params.timestampSeconds ?? 1765300000,
  };
  const message = params.message ?? "Commit message";
  const parents = params.parents ?? [];
  const hash = hashCommit({
    treeHash,
    parents,
    authorName: author.name,
    authorEmail: author.email,
    timestampSeconds: author.timestampSeconds,
    message,
  });

  return {
    hash,
    parents,
    treeHash,
    tree: params.entries,
    author,
    message,
  };
}

describe("Task 2.2: Commit & Branch models, tree cap, hash recomputation, and optimistic CAS", () => {
  let repoId = "";
  let userId = "";

  beforeAll(async () => {
    await mongoose.connect(`${TEST_MONGO_URI}_commit_branch`);
    await Promise.all([
      UserModel.syncIndexes(),
      RepositoryModel.syncIndexes(),
      CommitModel.syncIndexes(),
      BranchModel.syncIndexes(),
    ]);
  });

  afterAll(async () => {
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await Promise.all([
      UserModel.deleteMany({}),
      RepositoryModel.deleteMany({}),
      CommitModel.deleteMany({}),
      BranchModel.deleteMany({}),
    ]);

    const user = await UserModel.create({
      username: "vcs-dev",
      email: "vcs-dev@example.com",
      emailVerified: true,
      role: "user",
    });
    const repo = await RepositoryModel.create({
      owner: user._id,
      name: "engine-repo",
      nameLower: "engine-repo",
      visibility: "public",
    });

    userId = String(user._id);
    repoId = String(repo._id);
  });

  it("rejects mismatched hashes, hostile paths, and trees exceeding 5000 entries", () => {
    const blobHash = hashBlob("hello world\n");
    const validCommit = makeSignedCommit({
      entries: [{ path: "src/app.ts", blob: blobHash, size: 12, mode: "100644" }],
    });

    const verified = verifyAndNormalizeCommit(validCommit);
    expect(verified.hash).toBe(validCommit.hash);

    // Spoofed tree hash
    expect(() =>
      verifyAndNormalizeCommit({ ...validCommit, treeHash: "0".repeat(64) })
    ).toThrow(/Tree hash mismatch/);

    // Spoofed commit hash
    expect(() =>
      verifyAndNormalizeCommit({ ...validCommit, hash: "f".repeat(64) })
    ).toThrow(/Commit hash mismatch/);

    // Hostile path traversal / reserved segment
    expect(() =>
      verifyAndNormalizeCommit({
        ...validCommit,
        tree: [{ path: "../escape", blob: blobHash, size: 12, mode: "100644" }],
      })
    ).toThrow(/not contain '\.' or '\.\.'/);

    // Over 5000 entries rejected cleanly
    const overCapTree: TreeEntry[] = Array.from(
      { length: MAX_FILES_PER_COMMIT + 1 },
      (_, i) => ({
        path: `f/${i}.txt`,
        blob: blobHash,
        size: 12,
        mode: "100644",
      })
    );
    expect(() =>
      verifyAndNormalizeCommit({
        ...validCommit,
        tree: overCapTree,
      })
    ).toThrow(/5000/);
  });

  it("inserts commits idempotently and enforces unique {repo, hash}", async () => {
    const blobHash = hashBlob("content");
    const c1 = makeSignedCommit({
      entries: [{ path: "README.md", blob: blobHash, size: 7, mode: "100644" }],
      message: "First",
    });

    await insertCommitsIdempotently(repoId, [c1], userId);
    // Retry inserting same commit succeeds idempotently with 1 doc stored
    await insertCommitsIdempotently(repoId, [c1], userId);

    const count = await CommitModel.countDocuments({ repo: repoId });
    expect(count).toBe(1);
  });

  it("updates branches atomically via expectedOldHead and rejects concurrent races with NON_FAST_FORWARD", async () => {
    expect(validateBranchName("feat-phase-2")).toBe("feat-phase-2");
    expect(() => validateBranchName("feat/phase-2")).toThrow();
    expect(() => validateBranchName("bad/../branch")).toThrow();
    expect(() => validateBranchName("main.lock")).toThrow();

    const blobHash = hashBlob("v1");
    const c1 = makeSignedCommit({
      entries: [{ path: "a.txt", blob: blobHash, size: 2, mode: "100644" }],
      message: "v1",
      timestampSeconds: 1765300001,
    });
    const c2 = makeSignedCommit({
      entries: [{ path: "a.txt", blob: hashBlob("v2"), size: 2, mode: "100644" }],
      parents: [c1.hash],
      message: "v2",
      timestampSeconds: 1765300002,
    });
    const c3 = makeSignedCommit({
      entries: [{ path: "a.txt", blob: hashBlob("v3"), size: 2, mode: "100644" }],
      parents: [c1.hash],
      message: "v3",
      timestampSeconds: 1765300003,
    });

    await insertCommitsIdempotently(repoId, [c1, c2, c3], userId);

    // Concurrent initial branch creations: exactly one succeeds, second gets NON_FAST_FORWARD (409)
    const initialResults = await Promise.allSettled([
      updateBranchHeadOptimistic({
        repoId,
        name: "main",
        expectedOldHead: null,
        newHead: c1.hash,
      }),
      updateBranchHeadOptimistic({
        repoId,
        name: "main",
        expectedOldHead: null,
        newHead: c1.hash,
      }),
    ]);

    const fulfilled = initialResults.filter((r) => r.status === "fulfilled");
    const rejected = initialResults.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason.code).toBe(
      "NON_FAST_FORWARD"
    );

    // Concurrent updates against c1: exactly one wins, second gets NON_FAST_FORWARD (409)
    const raceResults = await Promise.allSettled([
      updateBranchHeadOptimistic({
        repoId,
        name: "main",
        expectedOldHead: c1.hash,
        newHead: c2.hash,
      }),
      updateBranchHeadOptimistic({
        repoId,
        name: "main",
        expectedOldHead: c1.hash,
        newHead: c3.hash,
      }),
    ]);

    expect(raceResults.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const raceRejected = raceResults.filter(
      (r) => r.status === "rejected"
    ) as PromiseRejectedResult[];
    expect(raceRejected).toHaveLength(1);
    expect(raceRejected[0]?.reason.statusCode).toBe(409);
    expect(raceRejected[0]?.reason.code).toBe("NON_FAST_FORWARD");

    const topic = await createRepoBranch({
      repoId,
      name: "feature-test",
      head: c1.hash,
    });
    expect(topic.name).toBe("feature-test");

    await expect(deleteRepoBranch(repoId, "main", "main")).rejects.toThrow();
    await deleteRepoBranch(repoId, "feature-test", "main");
  });
});
