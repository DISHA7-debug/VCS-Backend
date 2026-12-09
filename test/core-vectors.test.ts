import { describe, it, expect } from "vitest";
import {
  assertValidRepoPath,
  detectTreeCollisions,
  hashBlob,
  hashCommit,
  hashTree,
  validateRepoPath,
  type FileMode,
  type TreeEntry,
} from "@reposphere/core";
import { verifyAndNormalizeCommit } from "../src/modules/vcs/commit.service";
import vectors from "../packages/core/vectors/test-vectors.json";

describe("Task 2.1 Hardening: Server workspace & commit verification against shared vectors", () => {
  it("passes every committed blob, UTF-8 tree, commit, path, and collision vector via @reposphere/core", () => {
    for (const blob of vectors.blobs) {
      expect(hashBlob(Buffer.from(blob.utf8, "utf8"))).toBe(blob.sha256);
    }

    for (const tree of vectors.trees) {
      expect(hashTree(tree.entries as TreeEntry[])).toBe(tree.treeHash);
    }

    for (const commit of vectors.commits) {
      expect(hashCommit(commit.input)).toBe(commit.commitHash);
    }

    for (const validPath of vectors.paths.valid) {
      expect(assertValidRepoPath(validPath)).toBe(validPath);
    }

    for (const invalidPath of vectors.paths.invalid) {
      expect(validateRepoPath(invalidPath).ok).toBe(false);
    }

    for (const c of vectors.collisions) {
      expect(
        detectTreeCollisions(c.paths).map((x) => x.normalizedKey)
      ).toEqual(c.expectedKeys);
    }
  });

  it("rejects hostile author injection and invalid modes in API verifyAndNormalizeCommit while allowing case-colliding trees", () => {
    const blobHash = hashBlob("data");
    const collisionEntries: TreeEntry[] = [
      { path: "README.md", blob: blobHash, size: 4, mode: "100644" },
      { path: "readme.md", blob: blobHash, size: 4, mode: "100644" },
    ];
    const treeHash = hashTree(collisionEntries);
    const author = {
      name: "Alice",
      email: "alice@example.com",
      timestampSeconds: 1765300000,
    };
    const hash = hashCommit({
      treeHash,
      parents: [],
      authorName: author.name,
      authorEmail: author.email,
      timestampSeconds: author.timestampSeconds,
      message: "Allow case-colliding files on server",
    });

    // Server accepts case-colliding trees (CLI handles checkout warnings cleanly)
    const verified = verifyAndNormalizeCommit({
      hash,
      parents: [],
      treeHash,
      tree: collisionEntries,
      author,
      message: "Allow case-colliding files on server",
    });
    expect(verified.tree).toHaveLength(2);
    expect(detectTreeCollisions(verified.tree.map((t) => t.path))).toHaveLength(1);

    // Server rejects symlink & invalid modes
    for (const badMode of vectors.hostile.invalidModes) {
      expect(() =>
        verifyAndNormalizeCommit({
          hash,
          parents: [],
          treeHash,
          tree: [{ path: "x", blob: blobHash, size: 4, mode: badMode as FileMode }],
          author,
          message: "bad mode",
        })
      ).toThrow();
    }

    // Server rejects hostile author header injection attempts
    for (const forged of vectors.hostile.forgedAuthors) {
      expect(() =>
        verifyAndNormalizeCommit({
          hash,
          parents: [],
          treeHash,
          tree: collisionEntries,
          author: {
            name: forged.authorName,
            email: forged.authorEmail,
            timestampSeconds: 1765300000,
          },
          message: "forged",
        })
      ).toThrow();
    }
  });
});
