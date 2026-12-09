import { describe, it, expect } from "vitest";
import vectors from "../vectors/test-vectors.json";
import {
  MAX_COMMIT_MESSAGE_BYTES,
  MAX_FILES_PER_COMMIT,
  assertValidRepoPath,
  detectTreeCollisions,
  formatCommitPayload,
  formatTreePayload,
  hashBlob,
  hashCommit,
  hashTree,
  validateRepoPath,
  type FileMode,
  type TreeEntry,
} from "../src";

describe("@reposphere/core internal unit + hardened vector suite", () => {
  it("matches all blob, raw UTF-8 tree, and commit vectors", () => {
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

  it("validates allowed and rejected repository paths including Unicode and byte bounds", () => {
    for (const p of vectors.paths.valid) {
      expect(validateRepoPath(p)).toEqual({ ok: true, path: p });
      expect(assertValidRepoPath(p)).toBe(p);
    }

    for (const p of vectors.paths.invalid) {
      expect(validateRepoPath(p).ok).toBe(false);
      expect(() => assertValidRepoPath(p)).toThrow();
    }

    const fourByteChar = "\u{1F600}";
    expect(validateRepoPath(fourByteChar.repeat(256)).ok).toBe(true);
    expect(validateRepoPath(fourByteChar.repeat(256) + "a").ok).toBe(false);
  });

  it("detects case-fold and Unicode NFC/NFD collisions cleanly without rejecting trees", () => {
    for (const c of vectors.collisions) {
      const detected = detectTreeCollisions(c.paths);
      expect(detected.map((d) => d.normalizedKey)).toEqual(c.expectedKeys);
    }
  });

  it("rejects symlinks, unsupported modes, hostile author fields, and oversized headers/messages", () => {
    const hash = "a".repeat(64);
    const treeHash = hashTree([
      { path: "README.md", blob: hash, size: 1, mode: "100644" },
    ]);

    for (const badMode of vectors.hostile.invalidModes) {
      expect(() =>
        hashTree([{ path: "bad.txt", blob: hash, size: 1, mode: badMode as FileMode }])
      ).toThrow(/Unsupported file mode/);
    }

    for (const hostile of vectors.hostile.forgedAuthors) {
      expect(() =>
        hashCommit({
          treeHash,
          parents: [],
          authorName: hostile.authorName,
          authorEmail: hostile.authorEmail,
          timestampSeconds: 1765300000,
          message: "ok",
        })
      ).toThrow();
    }

    expect(() =>
      hashCommit({
        treeHash,
        parents: [],
        authorName: "Alice",
        authorEmail: "alice@example.com",
        timestampSeconds: 1765300000,
        message: "m".repeat(MAX_COMMIT_MESSAGE_BYTES + 1),
      })
    ).toThrow(/Commit message exceeds/);

    const atCap = Array.from({ length: MAX_FILES_PER_COMMIT }, (_, i) => ({
      path: `dir/file-${i}.txt`,
      blob: hash,
      size: 1,
      mode: "100644" as FileMode,
    }));
    expect(hashTree(atCap)).toMatch(/^[a-f0-9]{64}$/);
    expect(() =>
      hashTree([...atCap, { path: "extra.txt", blob: hash, size: 1, mode: "100644" }])
    ).toThrow(/5000/);
  });
});
