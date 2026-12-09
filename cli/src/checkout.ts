import fs from "node:fs";
import path from "node:path";
import {
  assertValidRepoPath,
  detectTreeCollisions,
  type TreeEntry,
} from "@reposphere/core";
import {
  atomicWriteFile,
  createIgnoreMatcher,
  detectFileMode,
  ensurePathInsideRoot,
  hashBlobFile,
  pruneEmptyParentDirs,
  walkWorkingFiles,
} from "./fs-utils";
import {
  getCommitTreeMap,
  readBlobBufferVerified,
  readStagingIndex,
  resolveHeadCommitHash,
  writeHead,
} from "./repo-store";
import { CliError, type HeadState } from "./types";

async function assertCleanWorkingTreeForCheckout(
  repoRoot: string,
  targetEntries: readonly TreeEntry[]
): Promise<void> {
  const index = readStagingIndex(repoRoot);
  if (Object.keys(index.entries).length > 0) {
    throw new CliError(
      "DIRTY_WORKTREE",
      "Refusing checkout: you have staged changes. Commit them first."
    );
  }

  const headHash = resolveHeadCommitHash(repoRoot);
  const currentTree = getCommitTreeMap(repoRoot, headHash);

  for (const [trackedPath, entry] of currentTree.entries()) {
    const absPath = ensurePathInsideRoot(repoRoot, trackedPath);
    if (!fs.existsSync(absPath)) {
      throw new CliError(
        "DIRTY_WORKTREE",
        `Refusing checkout: uncommitted local deletion of '${trackedPath}'`
      );
    }
    const stat = fs.lstatSync(absPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new CliError(
        "DIRTY_WORKTREE",
        `Refusing checkout: local modification on '${trackedPath}'`
      );
    }
    const currentMode = detectFileMode(stat);
    const { hash } = await hashBlobFile(absPath);
    if (hash !== entry.blob || currentMode !== entry.mode) {
      throw new CliError(
        "DIRTY_WORKTREE",
        `Refusing checkout: uncommitted local modifications in '${trackedPath}'`
      );
    }
  }

  // Ensure untracked files won't be silently overwritten by incoming targetTree paths
  const ignoreMatcher = createIgnoreMatcher(repoRoot);
  const workingFiles = walkWorkingFiles(repoRoot, ignoreMatcher);
  const incomingNormalized = new Set(
    targetEntries.map((e) => e.path.normalize("NFC").toLowerCase())
  );

  for (const wf of workingFiles) {
    if (!currentTree.has(wf.relPath)) {
      if (incomingNormalized.has(wf.relPath.normalize("NFC").toLowerCase())) {
        throw new CliError(
          "DIRTY_WORKTREE",
          `Refusing checkout: untracked file '${wf.relPath}' would be overwritten`
        );
      }
    }
  }
}

export async function performCheckout(params: {
  repoRoot: string;
  targetTree: readonly TreeEntry[];
  nextHead: HeadState;
}): Promise<{ warnings: string[] }> {
  const { repoRoot, targetTree, nextHead } = params;
  const warnings: string[] = [];

  // 1. Validate every path against traversal & containment before touching disk
  const targetMap = new Map<string, TreeEntry>();
  for (const entry of targetTree) {
    assertValidRepoPath(entry.path);
    ensurePathInsideRoot(repoRoot, entry.path);
    targetMap.set(entry.path, entry);
  }

  // 2. Detect case-fold and Unicode NFC/NFD collisions
  const collisions = detectTreeCollisions(targetTree.map((e) => e.path));
  for (const col of collisions) {
    warnings.push(
      `Warning: case-fold/Unicode path collision detected for '${col.normalizedKey}': ${col.paths.join(", ")}`
    );
  }

  // 3. Refuse to overwrite uncommitted changes or colliding untracked files
  await assertCleanWorkingTreeForCheckout(repoRoot, targetTree);

  // 4. Verify all required target blobs exist cleanly BEFORE removing current files
  const blobPayloads = new Map<string, Buffer>();
  for (const entry of targetTree) {
    if (!blobPayloads.has(entry.blob)) {
      blobPayloads.set(entry.blob, readBlobBufferVerified(repoRoot, entry.blob));
    }
  }

  // 5. Remove tracked files absent from targetTree
  const oldHeadHash = resolveHeadCommitHash(repoRoot);
  const oldTree = getCommitTreeMap(repoRoot, oldHeadHash);
  for (const oldPath of oldTree.keys()) {
    if (!targetMap.has(oldPath)) {
      const absOld = ensurePathInsideRoot(repoRoot, oldPath);
      if (fs.existsSync(absOld)) {
        fs.unlinkSync(absOld);
        pruneEmptyParentDirs(repoRoot, oldPath);
      }
    }
  }

  // 6. Write targetTree files atomically via temp-file-then-rename
  for (const entry of targetTree) {
    const absTarget = ensurePathInsideRoot(repoRoot, entry.path);
    const bytes = blobPayloads.get(entry.blob)!;
    const posixMode = entry.mode === "100755" ? 0o755 : 0o644;
    atomicWriteFile(absTarget, bytes, posixMode);
  }

  // 7. Update HEAD atomically
  writeHead(repoRoot, nextHead);

  // Ensure repo root still resolves cleanly
  path.resolve(repoRoot);
  return { warnings };
}
