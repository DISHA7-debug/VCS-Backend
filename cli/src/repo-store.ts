import fs from "node:fs";
import path from "node:path";
import {
  SHA256_HEX_REGEX,
  assertSha256Hex,
  hashBlob,
  sortTreeEntries,
  type TreeEntry,
} from "@reposphere/core";
import { atomicWriteFile, hashBlobFile, safeReadJson } from "./fs-utils";
import {
  CliError,
  type HeadState,
  type LocalCommit,
  type RemoteSpec,
  type RepoConfig,
  type StagingIndex,
} from "./types";

const BRANCH_NAME_REGEX = /^[A-Za-z0-9._/-]{1,120}$/;

export function assertValidBranchName(rawName: string): string {
  const name = rawName.trim();
  if (
    !BRANCH_NAME_REGEX.test(name) ||
    name.startsWith("/") ||
    name.endsWith("/") ||
    name.startsWith(".") ||
    name.includes("..") ||
    name.includes("//") ||
    name.endsWith(".lock")
  ) {
    throw new CliError("INVALID_BRANCH_NAME", `Invalid branch name '${rawName}'`);
  }
  return name;
}

export function reposphereDir(repoRoot: string): string {
  return path.join(repoRoot, ".reposphere");
}

export function findRepoRoot(startDir = process.cwd()): string {
  let current = path.resolve(startDir);
  while (true) {
    const candidate = path.join(current, ".reposphere");
    if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new CliError(
        "NOT_A_REPOSITORY",
        "Not a RepoSphere repository (no .reposphere directory found)"
      );
    }
    current = parent;
  }
}

export function initRepositoryStorage(params: {
  targetDir: string;
  defaultBranch?: string;
  remote?: RemoteSpec;
}): string {
  const root = path.resolve(params.targetDir);
  const metaDir = reposphereDir(root);
  if (fs.existsSync(metaDir)) {
    throw new CliError(
      "ALREADY_INITIALIZED",
      `Repository already initialized at ${root}`
    );
  }

  const branch = assertValidBranchName(params.defaultBranch ?? "main");
  fs.mkdirSync(path.join(metaDir, "objects"), { recursive: true });
  fs.mkdirSync(path.join(metaDir, "commits"), { recursive: true });
  fs.mkdirSync(path.join(metaDir, "refs", "heads"), { recursive: true });

  const config: RepoConfig = {
    version: 1,
    defaultBranch: branch,
    ...(params.remote ? { remote: params.remote } : {}),
  };

  atomicWriteFile(
    path.join(metaDir, "config.json"),
    JSON.stringify(config, null, 2) + "\n"
  );
  writeHead(root, { type: "ref", branch });
  writeStagingIndex(root, { version: 1, entries: {} });

  return root;
}

export function readRepoConfig(repoRoot: string): RepoConfig {
  const config = safeReadJson<RepoConfig>(
    path.join(reposphereDir(repoRoot), "config.json")
  );
  if (!config) {
    throw new CliError("CORRUPT_REPO", "Missing .reposphere/config.json");
  }
  return config;
}

export function writeRepoConfig(repoRoot: string, config: RepoConfig): void {
  atomicWriteFile(
    path.join(reposphereDir(repoRoot), "config.json"),
    JSON.stringify(config, null, 2) + "\n"
  );
}

export function readHead(repoRoot: string): HeadState {
  const head = safeReadJson<HeadState>(path.join(reposphereDir(repoRoot), "HEAD"));
  if (!head) {
    throw new CliError("CORRUPT_REPO", "Missing .reposphere/HEAD");
  }
  return head;
}

export function writeHead(repoRoot: string, state: HeadState): void {
  atomicWriteFile(
    path.join(reposphereDir(repoRoot), "HEAD"),
    JSON.stringify(state, null, 2) + "\n"
  );
}

export function branchRefPath(repoRoot: string, branchName: string): string {
  const valid = assertValidBranchName(branchName);
  const refsRoot = path.resolve(reposphereDir(repoRoot), "refs", "heads");
  const target = path.resolve(refsRoot, valid);
  if (!target.startsWith(refsRoot + path.sep)) {
    throw new CliError("INVALID_BRANCH_NAME", `Invalid branch name '${branchName}'`);
  }
  return target;
}

export function readBranchHead(repoRoot: string, branchName: string): string | null {
  const p = branchRefPath(repoRoot, branchName);
  if (!fs.existsSync(p)) return null;
  const hash = fs.readFileSync(p, "utf8").trim();
  if (!hash) return null;
  return assertSha256Hex(hash, `branch '${branchName}' head`);
}

export function writeBranchHead(
  repoRoot: string,
  branchName: string,
  hash: string
): void {
  const validHash = assertSha256Hex(hash, "branch head");
  atomicWriteFile(branchRefPath(repoRoot, branchName), validHash + "\n");
}

export function deleteBranchRef(repoRoot: string, branchName: string): void {
  const p = branchRefPath(repoRoot, branchName);
  if (!fs.existsSync(p)) {
    throw new CliError("BRANCH_NOT_FOUND", `Branch '${branchName}' does not exist`);
  }
  fs.unlinkSync(p);
}

export function listBranches(
  repoRoot: string
): Array<{ name: string; head: string; current: boolean }> {
  const headsRoot = path.join(reposphereDir(repoRoot), "refs", "heads");
  const headState = readHead(repoRoot);
  const currentBranch = headState.type === "ref" ? headState.branch : null;
  const results: Array<{ name: string; head: string; current: boolean }> = [];

  function walkRefs(dir: string, prefix = ""): void {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walkRefs(full, name);
      } else if (entry.isFile()) {
        const hash = fs.readFileSync(full, "utf8").trim();
        if (SHA256_HEX_REGEX.test(hash)) {
          results.push({
            name,
            head: hash,
            current: name === currentBranch,
          });
        }
      }
    }
  }

  walkRefs(headsRoot);
  return results.sort((a, b) => a.name.localeCompare(b.name));
}

export function resolveHeadCommitHash(repoRoot: string): string | null {
  const head = readHead(repoRoot);
  if (head.type === "detached") {
    return head.hash;
  }
  return readBranchHead(repoRoot, head.branch);
}

export function blobObjectPath(repoRoot: string, hash: string): string {
  const valid = assertSha256Hex(hash, "blob hash");
  return path.join(reposphereDir(repoRoot), "objects", valid);
}

export async function storeBlobFromFile(
  repoRoot: string,
  absFilePath: string
): Promise<{ hash: string; size: number }> {
  const { hash, size } = await hashBlobFile(absFilePath);
  const objPath = blobObjectPath(repoRoot, hash);
  if (!fs.existsSync(objPath)) {
    const content = fs.readFileSync(absFilePath);
    atomicWriteFile(objPath, content);
  }
  return { hash, size };
}

export function storeBlobBufferVerified(
  repoRoot: string,
  expectedHash: string,
  content: Buffer
): void {
  const valid = assertSha256Hex(expectedHash, "blob hash");
  const actual = hashBlob(content);
  if (actual !== valid) {
    throw new CliError(
      "BLOB_HASH_MISMATCH",
      `Integrity failure: expected blob ${valid}, got ${actual}`
    );
  }
  const objPath = blobObjectPath(repoRoot, valid);
  if (!fs.existsSync(objPath)) {
    atomicWriteFile(objPath, content);
  }
}

export function readBlobBufferVerified(repoRoot: string, hash: string): Buffer {
  const valid = assertSha256Hex(hash, "blob hash");
  const objPath = blobObjectPath(repoRoot, valid);
  if (!fs.existsSync(objPath)) {
    throw new CliError("MISSING_LOCAL_BLOB", `Local blob object missing: ${valid}`);
  }
  const buf = fs.readFileSync(objPath);
  const actual = hashBlob(buf);
  if (actual !== valid) {
    throw new CliError(
      "CORRUPT_LOCAL_BLOB",
      `Local blob object corrupted for ${valid} (computed ${actual})`
    );
  }
  return buf;
}

export function commitFilePath(repoRoot: string, hash: string): string {
  const valid = assertSha256Hex(hash, "commit hash");
  return path.join(reposphereDir(repoRoot), "commits", `${valid}.json`);
}

export function saveCommit(repoRoot: string, commit: LocalCommit): void {
  assertSha256Hex(commit.hash, "commit hash");
  atomicWriteFile(
    commitFilePath(repoRoot, commit.hash),
    JSON.stringify(commit, null, 2) + "\n"
  );
}

export function readCommit(repoRoot: string, hash: string): LocalCommit | null {
  if (!SHA256_HEX_REGEX.test(hash)) return null;
  return safeReadJson<LocalCommit>(commitFilePath(repoRoot, hash));
}

export function resolveRefOrCommit(repoRoot: string, refOrHash: string): {
  commitHash: string;
  branchName: string | null;
} {
  const trimmed = refOrHash.trim();
  if (SHA256_HEX_REGEX.test(trimmed)) {
    if (!readCommit(repoRoot, trimmed)) {
      throw new CliError("COMMIT_NOT_FOUND", `Commit not found: ${trimmed}`);
    }
    return { commitHash: trimmed, branchName: null };
  }

  const branchName = assertValidBranchName(trimmed);
  const branchHead = readBranchHead(repoRoot, branchName);
  if (!branchHead) {
    throw new CliError("REF_NOT_FOUND", `Branch or commit not found: ${refOrHash}`);
  }
  return { commitHash: branchHead, branchName };
}

export function readStagingIndex(repoRoot: string): StagingIndex {
  return (
    safeReadJson<StagingIndex>(path.join(reposphereDir(repoRoot), "index.json")) ?? {
      version: 1,
      entries: {},
    }
  );
}

export function writeStagingIndex(repoRoot: string, index: StagingIndex): void {
  atomicWriteFile(
    path.join(reposphereDir(repoRoot), "index.json"),
    JSON.stringify(index, null, 2) + "\n"
  );
}

export function clearStagingIndex(repoRoot: string): void {
  writeStagingIndex(repoRoot, { version: 1, entries: {} });
}

export function getCommitTreeMap(
  repoRoot: string,
  commitHash: string | null
): Map<string, TreeEntry> {
  const map = new Map<string, TreeEntry>();
  if (!commitHash) return map;

  const commit = readCommit(repoRoot, commitHash);
  if (!commit) {
    throw new CliError("COMMIT_NOT_FOUND", `Local commit not found: ${commitHash}`);
  }

  for (const entry of sortTreeEntries(commit.tree)) {
    map.set(entry.path, entry);
  }
  return map;
}

export function collectLocalAncestorChain(
  repoRoot: string,
  startHash: string,
  stopAtHash: string | null
): LocalCommit[] {
  const ordered: LocalCommit[] = [];
  const visited = new Set<string>();

  function dfs(hash: string): boolean {
    if (stopAtHash !== null && hash === stopAtHash) {
      return true;
    }
    if (visited.has(hash)) {
      return false;
    }
    visited.add(hash);

    const commit = readCommit(repoRoot, hash);
    if (!commit) {
      return false;
    }

    let foundStop = stopAtHash === null && commit.parents.length === 0;
    for (const parent of commit.parents) {
      if (dfs(parent)) {
        foundStop = true;
      }
    }
    ordered.push(commit);
    return foundStop;
  }

  const reachedStop = dfs(startHash);
  if (stopAtHash !== null && !reachedStop) {
    throw new CliError(
      "NON_FAST_FORWARD",
      `Remote head ${stopAtHash} is not an ancestor of local head ${startHash}. Run 'reposphere pull' first.`
    );
  }

  return ordered;
}
