import { describe, it, expect } from "vitest";
import {
  assertValidRepoPath,
  hashBlob,
  hashCommit,
  hashTree,
  validateRepoPath,
  type TreeEntry,
} from "@reposphere/core";
import vectors from "../packages/core/vectors/test-vectors.json";

describe("Task 2.1: Server workspace consumption of @reposphere/core shared vectors", () => {
  it("resolves @reposphere/core and passes every committed blob/tree/commit/path vector", () => {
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
  });
});
