import { describe, it, expect } from "vitest";
import vectors from "../vectors/test-vectors.json";
import {
  MAX_FILES_PER_COMMIT,
  assertValidRepoPath,
  formatCommitPayload,
  formatTreePayload,
  hashBlob,
  hashCommit,
  hashTree,
  validateRepoPath,
  type FileMode,
  type TreeEntry,
} from "../src";

describe("@reposphere/core internal unit + vector suite", () => {
  it("matches all blob, tree, and commit vectors", () => {
    for (const blob of vectors.blobs) {
      expect(hashBlob(blob.utf8)).toBe(blob.sha256);
    }

    for (const tree of vectors.trees) {
      const entries = tree.entries as TreeEntry[];
      expect(formatTreePayload(entries)).toBe(tree.canonicalPayload);
      expect(hashTree(entries)).toBe(tree.treeHash);
    }

    for (const commit of vectors.commits) {
      expect(formatCommitPayload(commit.input)).toBe(commit.canonicalPayload);
      expect(hashCommit(commit.input)).toBe(commit.commitHash);
    }
  });

  it("validates allowed and rejected repository paths from vectors and byte bounds", () => {
    for (const p of vectors.paths.valid) {
      expect(validateRepoPath(p)).toEqual({ ok: true, path: p });
      expect(assertValidRepoPath(p)).toBe(p);
    }

    for (const p of vectors.paths.invalid) {
      expect(validateRepoPath(p).ok).toBe(false);
      expect(() => assertValidRepoPath(p)).toThrow();
    }

    // Multi-byte UTF-8 path boundary: 256 * 4 = 1024 valid, +1 byte rejected
    const fourByteChar = "\u{1F600}";
    expect(validateRepoPath(fourByteChar.repeat(256)).ok).toBe(true);
    expect(validateRepoPath(fourByteChar.repeat(256) + "a").ok).toBe(false);
  });

  it("enforces MAX_FILES_PER_COMMIT (5000), unique paths, valid modes, and non-negative integer sizes", () => {
    const hash = "a".repeat(64);
    const makeEntry = (i: number): TreeEntry => ({
      path: `dir/file-${i}.txt`,
      blob: hash,
      size: 1,
      mode: "100644",
    });

    const atCap = Array.from({ length: MAX_FILES_PER_COMMIT }, (_, i) =>
      makeEntry(i)
    );
    expect(hashTree(atCap)).toMatch(/^[a-f0-9]{64}$/);

    const overCap = [...atCap, makeEntry(MAX_FILES_PER_COMMIT)];
    expect(() => hashTree(overCap)).toThrow(/5000/);

    expect(() =>
      hashTree([
        { path: "dup.txt", blob: hash, size: 1, mode: "100644" },
        { path: "dup.txt", blob: hash, size: 1, mode: "100755" },
      ])
    ).toThrow(/Duplicate/);

    expect(() =>
      hashTree([
        {
          path: "badmode.txt",
          blob: hash,
          size: 1,
          mode: "120000" as FileMode,
        },
      ])
    ).toThrow(/Unsupported file mode/);

    expect(() =>
      hashTree([{ path: "neg.txt", blob: hash, size: -1, mode: "100644" }])
    ).toThrow(/Invalid size/);
  });
});
