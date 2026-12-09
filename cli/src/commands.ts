import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CoreValidationError,
  hashCommit,
  hashTree,
  sortTreeEntries,
  validateTreeEntries,
  type TreeEntry,
} from "@reposphere/core";
import {
  apiGetBlobDownloadUrls,
  apiPullPlan,
  apiPushFinalize,
  apiPushInit,
  downloadAndVerifyBlobsInParallel,
  uploadBlobsInParallel,
} from "./api-client";
import { performCheckout } from "./checkout";
import {
  loadCredentials,
  parseRemoteTarget,
  readTokenSecurely,
  saveCredentials,
  validateApiUrl,
} from "./config-store";
import {
  MAX_FILE_SIZE_BYTES,
  MAX_FILES_PER_COMMIT,
  createIgnoreMatcher,
  detectFileMode,
  ensurePathInsideRoot,
  hashBlobFile,
  isSecretLikePath,
  walkWorkingFiles,
} from "./fs-utils";
import {
  assertValidBranchName,
  blobObjectPath,
  clearStagingIndex,
  collectLocalAncestorChain,
  deleteBranchRef,
  findRepoRoot,
  getCommitTreeMap,
  initRepositoryStorage,
  listBranches,
  readBlobBufferVerified,
  readBranchHead,
  readCommit,
  readHead,
  readRepoConfig,
  readStagingIndex,
  resolveHeadCommitHash,
  resolveRefOrCommit,
  saveCommit,
  storeBlobBufferVerified,
  storeBlobFromFile,
  writeBranchHead,
  writeHead,
  writeRepoConfig,
  writeStagingIndex,
} from "./repo-store";
import {
  CliError,
  type LocalCommit,
  type RemoteSpec,
} from "./types";

function resolveRemoteFromArgs(
  repoRoot: string,
  explicitRemote?: string,
  fallbackApiUrl?: string
): RemoteSpec {
  if (explicitRemote) {
    return parseRemoteTarget(explicitRemote, fallbackApiUrl);
  }
  const config = readRepoConfig(repoRoot);
  if (!config.remote) {
    throw new CliError(
      "MISSING_REMOTE",
      "No remote configured. Run 'reposphere init --remote <url>' or pass '--remote <url>'."
    );
  }
  return {
    apiUrl: validateApiUrl(config.remote.apiUrl),
    owner: config.remote.owner,
    name: config.remote.name,
  };
}

function getActiveBranchOrThrow(repoRoot: string): string {
  const head = readHead(repoRoot);
  if (head.type !== "ref") {
    throw new CliError(
      "DETACHED_HEAD",
      "HEAD is detached; checkout or specify a branch name explicitly"
    );
  }
  return head.branch;
}

export async function cmdLogin(opts: {
  apiUrl?: string;
  tokenStdin?: boolean;
  profile?: string;
}): Promise<void> {
  const apiUrl = validateApiUrl(
    opts.apiUrl || process.env.REPOSPHERE_API_URL || "http://127.0.0.1:3002"
  );
  const token = await readTokenSecurely({ tokenStdin: opts.tokenStdin });
  const credPath = saveCredentials({ apiUrl, token, profile: opts.profile });
  console.log(`Logged in to ${apiUrl} (saved mode 0600 credentials at ${credPath})`);
}

export async function cmdInit(opts: {
  remote?: string;
  branch?: string;
  directory?: string;
}): Promise<void> {
  const targetDir = path.resolve(opts.directory || process.cwd());
  const creds = loadCredentials();
  const remote = opts.remote
    ? parseRemoteTarget(opts.remote, creds?.apiUrl)
    : undefined;
  const root = initRepositoryStorage({
    targetDir,
    defaultBranch: opts.branch || "main",
    remote,
  });
  console.log(`Initialized empty RepoSphere repository in ${path.join(root, ".reposphere")}`);
}

export async function cmdAdd(paths: string[]): Promise<void> {
  if (paths.length === 0) {
    throw new CliError("NO_PATHS", "Specify paths to stage (e.g. 'reposphere add .')");
  }

  const repoRoot = findRepoRoot();
  const ignoreMatcher = createIgnoreMatcher(repoRoot);
  const index = readStagingIndex(repoRoot);
  const headHash = resolveHeadCommitHash(repoRoot);
  const headTree = getCommitTreeMap(repoRoot, headHash);

  const warnedSecrets = new Set<string>();
  const warnSecretOnce = (relPath: string) => {
    if (!warnedSecrets.has(relPath)) {
      warnedSecrets.add(relPath);
      console.error(`Warning: ignoring secret-like file '${relPath}' by default`);
    }
  };
  const warnSymlink = (relPath: string) => {
    console.error(
      `Warning: skipping symlink '${relPath}' (only regular/executable files supported)`
    );
  };

  let stagedCount = 0;

  for (const rawInput of paths) {
    const resolvedTarget = path.resolve(process.cwd(), rawInput);
    const relFromRootRaw = path.relative(repoRoot, resolvedTarget);
    const relFromRoot = relFromRootRaw.split(path.sep).join("/");

    if (relFromRoot.startsWith("..") || path.isAbsolute(relFromRoot)) {
      throw new CliError(
        "OUTSIDE_REPOSITORY",
        `Path is outside repository root: ${rawInput}`
      );
    }

    if (!fs.existsSync(resolvedTarget)) {
      // If a tracked file was deleted, stage its deletion cleanly
      if (relFromRoot && headTree.has(relFromRoot)) {
        index.entries[relFromRoot] = { path: relFromRoot, deleted: true };
        stagedCount++;
        continue;
      }
      throw new CliError("PATH_NOT_FOUND", `Path does not exist: ${rawInput}`);
    }

    const lstat = fs.lstatSync(resolvedTarget);
    if (lstat.isSymbolicLink()) {
      throw new CliError(
        "SYMLINK_UNSUPPORTED",
        `Symlinks are not supported: ${relFromRoot || rawInput}`
      );
    }

    if (lstat.isDirectory()) {
      const subPath = relFromRoot === "." ? "" : relFromRoot;
      const files = walkWorkingFiles(
        repoRoot,
        ignoreMatcher,
        {
          onSymlink: warnSymlink,
          onSecretIgnored: warnSecretOnce,
        },
        subPath
      );

      for (const file of files) {
        if (file.size > MAX_FILE_SIZE_BYTES) {
          throw new CliError(
            "FILE_TOO_LARGE",
            `File '${file.relPath}' (${file.size} bytes) exceeds 50 MB limit`
          );
        }
        const { hash, size } = await storeBlobFromFile(repoRoot, file.absPath);
        index.entries[file.relPath] = {
          path: file.relPath,
          mode: file.mode,
          blob: hash,
          size,
        };
        stagedCount++;
      }

      // Stage deletions for any tracked file under this directory missing from disk
      const prefix = subPath ? `${subPath}/` : "";
      for (const trackedPath of headTree.keys()) {
        if (!prefix || trackedPath.startsWith(prefix)) {
          const absTracked = ensurePathInsideRoot(repoRoot, trackedPath);
          if (!fs.existsSync(absTracked)) {
            index.entries[trackedPath] = { path: trackedPath, deleted: true };
            stagedCount++;
          }
        }
      }
      continue;
    }

    if (!lstat.isFile()) {
      throw new CliError("NOT_A_FILE", `Unsupported file type: ${relFromRoot}`);
    }

    if (isSecretLikePath(relFromRoot)) {
      warnSecretOnce(relFromRoot);
      continue;
    }

    if (ignoreMatcher.isIgnored(relFromRoot, false)) {
      console.error(`Ignoring '${relFromRoot}' (matched ignore rule)`);
      continue;
    }

    if (lstat.size > MAX_FILE_SIZE_BYTES) {
      throw new CliError(
        "FILE_TOO_LARGE",
        `File '${relFromRoot}' (${lstat.size} bytes) exceeds 50 MB limit`
      );
    }

    const { hash, size } = await storeBlobFromFile(repoRoot, resolvedTarget);
    index.entries[relFromRoot] = {
      path: relFromRoot,
      mode: detectFileMode(lstat),
      blob: hash,
      size,
    };
    stagedCount++;
  }

  if (Object.keys(index.entries).length > MAX_FILES_PER_COMMIT) {
    throw new CliError(
      "TREE_TOO_LARGE",
      `Too many files in commit (max ${MAX_FILES_PER_COMMIT})`
    );
  }

  writeStagingIndex(repoRoot, index);
  console.log(`Staged ${stagedCount} change(s)`);
}

export async function cmdStatus(): Promise<void> {
  const repoRoot = findRepoRoot();
  const head = readHead(repoRoot);
  const headHash = resolveHeadCommitHash(repoRoot);
  const headTree = getCommitTreeMap(repoRoot, headHash);
  const index = readStagingIndex(repoRoot);
  const ignoreMatcher = createIgnoreMatcher(repoRoot);
  const workingFiles = walkWorkingFiles(repoRoot, ignoreMatcher);
  const workingMap = new Map(workingFiles.map((f) => [f.relPath, f]));

  console.log(
    head.type === "ref"
      ? `On branch ${head.branch}`
      : `HEAD detached at ${head.hash.slice(0, 12)}`
  );

  const stagedLines: string[] = [];
  for (const [p, entry] of Object.entries(index.entries).sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    if (entry.deleted) {
      stagedLines.push(`  deleted:  ${p}`);
    } else if (headTree.has(p)) {
      stagedLines.push(`  modified: ${p}`);
    } else {
      stagedLines.push(`  new file: ${p}`);
    }
  }

  const unstagedLines: string[] = [];
  const untrackedLines: string[] = [];

  for (const [trackedPath, entry] of headTree.entries()) {
    const wf = workingMap.get(trackedPath);
    if (!wf) {
      if (!index.entries[trackedPath]?.deleted) {
        unstagedLines.push(`  deleted:  ${trackedPath}`);
      }
      continue;
    }
    const { hash } = await hashBlobFile(wf.absPath);
    const staged = index.entries[trackedPath];
    if (staged && !staged.deleted) {
      if (staged.blob !== hash || staged.mode !== wf.mode) {
        unstagedLines.push(`  modified: ${trackedPath}`);
      }
    } else if (entry.blob !== hash || entry.mode !== wf.mode) {
      unstagedLines.push(`  modified: ${trackedPath}`);
    }
  }

  for (const wf of workingFiles) {
    if (!headTree.has(wf.relPath) && !index.entries[wf.relPath]) {
      untrackedLines.push(`  ${wf.relPath}`);
    }
  }

  if (stagedLines.length > 0) {
    console.log("\nChanges staged for commit:");
    for (const l of stagedLines) console.log(l);
  }
  if (unstagedLines.length > 0) {
    console.log("\nChanges not staged for commit:");
    for (const l of unstagedLines) console.log(l);
  }
  if (untrackedLines.length > 0) {
    console.log("\nUntracked files:");
    for (const l of untrackedLines) console.log(l);
  }
  if (
    stagedLines.length === 0 &&
    unstagedLines.length === 0 &&
    untrackedLines.length === 0
  ) {
    console.log("nothing to commit, working tree clean");
  }
}

export async function cmdCommit(opts: {
  message?: string;
  authorName?: string;
  authorEmail?: string;
}): Promise<void> {
  const message = opts.message?.trim();
  if (!message) {
    throw new CliError("MISSING_MESSAGE", "Commit message is required (-m <message>)");
  }

  const repoRoot = findRepoRoot();
  const index = readStagingIndex(repoRoot);
  const stagedKeys = Object.keys(index.entries);
  if (stagedKeys.length === 0) {
    throw new CliError("NOTHING_STAGED", "Nothing staged to commit. Run 'reposphere add' first.");
  }

  const config = readRepoConfig(repoRoot);
  const head = readHead(repoRoot);
  const parentHash = resolveHeadCommitHash(repoRoot);
  const mergedTreeMap = getCommitTreeMap(repoRoot, parentHash);

  for (const entry of Object.values(index.entries)) {
    if (entry.deleted) {
      mergedTreeMap.delete(entry.path);
    } else {
      mergedTreeMap.set(entry.path, {
        path: entry.path,
        mode: entry.mode,
        blob: entry.blob,
        size: entry.size,
      });
    }
  }

  let sortedTree: TreeEntry[];
  let treeHash: string;
  let commitHash: string;

  const authorName =
    opts.authorName?.trim() ||
    config.author?.name ||
    process.env.REPOSPHERE_AUTHOR_NAME?.trim() ||
    os.userInfo().username ||
    "RepoSphere User";
  const authorEmail =
    opts.authorEmail?.trim() ||
    config.author?.email ||
    process.env.REPOSPHERE_AUTHOR_EMAIL?.trim() ||
    `${authorName.replace(/[^A-Za-z0-9._-]/g, "_")}@reposphere.local`;
  const timestampSeconds = Math.floor(Date.now() / 1000);
  const parents = parentHash ? [parentHash] : [];

  try {
    sortedTree = sortTreeEntries(validateTreeEntries([...mergedTreeMap.values()]));
    treeHash = hashTree(sortedTree);
    commitHash = hashCommit({
      treeHash,
      parents,
      authorName,
      authorEmail,
      timestampSeconds,
      message,
    });
  } catch (err) {
    if (err instanceof CoreValidationError) {
      throw new CliError(err.code, err.message);
    }
    throw err;
  }

  const commitObj: LocalCommit = {
    hash: commitHash,
    parents,
    treeHash,
    tree: sortedTree,
    author: {
      name: authorName,
      email: authorEmail,
      timestampSeconds,
    },
    message,
    committedAt: new Date(timestampSeconds * 1000).toISOString(),
  };

  saveCommit(repoRoot, commitObj);

  if (head.type === "ref") {
    writeBranchHead(repoRoot, head.branch, commitHash);
  } else {
    writeHead(repoRoot, { type: "detached", hash: commitHash });
  }

  // Clear staging index cleanly after every commit per specification
  clearStagingIndex(repoRoot);
  console.log(`[${head.type === "ref" ? head.branch : "detached"} ${commitHash.slice(0, 12)}] ${message}`);
}

export async function cmdLog(opts: { limit?: number }): Promise<void> {
  const repoRoot = findRepoRoot();
  const limit = opts.limit && opts.limit > 0 ? opts.limit : 20;
  let cursor = resolveHeadCommitHash(repoRoot);
  if (!cursor) {
    console.log("No commits yet");
    return;
  }

  let count = 0;
  while (cursor && count < limit) {
    const commit = readCommit(repoRoot, cursor);
    if (!commit) break;
    console.log(`commit ${commit.hash}`);
    console.log(`Author: ${commit.author.name} <${commit.author.email}>`);
    console.log(`Date:   ${commit.committedAt}`);
    console.log(`\n    ${commit.message}\n`);
    cursor = commit.parents[0] ?? null;
    count++;
  }
}

export async function cmdBranch(opts: {
  name?: string;
  deleteName?: string;
}): Promise<void> {
  const repoRoot = findRepoRoot();

  if (opts.deleteName) {
    const target = assertValidBranchName(opts.deleteName);
    const head = readHead(repoRoot);
    if (head.type === "ref" && head.branch === target) {
      throw new CliError(
        "CANNOT_DELETE_CURRENT_BRANCH",
        `Cannot delete currently checked-out branch '${target}'`
      );
    }
    deleteBranchRef(repoRoot, target);
    console.log(`Deleted branch ${target}`);
    return;
  }

  if (opts.name) {
    const target = assertValidBranchName(opts.name);
    if (readBranchHead(repoRoot, target)) {
      throw new CliError("BRANCH_EXISTS", `Branch '${target}' already exists`);
    }
    const headHash = resolveHeadCommitHash(repoRoot);
    if (!headHash) {
      throw new CliError("NO_COMMITS", "Cannot create branch before the first commit");
    }
    writeBranchHead(repoRoot, target, headHash);
    console.log(`Created branch ${target} at ${headHash.slice(0, 12)}`);
    return;
  }

  const branches = listBranches(repoRoot);
  for (const b of branches) {
    console.log(`${b.current ? "* " : "  "}${b.name} (${b.head.slice(0, 12)})`);
  }
}

export async function cmdCheckout(target: string): Promise<void> {
  if (!target) {
    throw new CliError("MISSING_TARGET", "Specify branch name or commit hash to checkout");
  }
  const repoRoot = findRepoRoot();
  const resolved = resolveRefOrCommit(repoRoot, target);
  const commit = readCommit(repoRoot, resolved.commitHash);
  if (!commit) {
    throw new CliError("COMMIT_NOT_FOUND", `Commit not found: ${resolved.commitHash}`);
  }

  const { warnings } = await performCheckout({
    repoRoot,
    targetTree: commit.tree,
    nextHead: resolved.branchName
      ? { type: "ref", branch: resolved.branchName }
      : { type: "detached", hash: resolved.commitHash },
  });

  for (const w of warnings) {
    console.error(w);
  }
  console.log(
    resolved.branchName
      ? `Switched to branch '${resolved.branchName}'`
      : `HEAD is now at ${resolved.commitHash.slice(0, 12)}`
  );
}

function renderUnifiedLines(
  filePath: string,
  oldBuf: Buffer | null,
  newBuf: Buffer | null
): string[] {
  const out: string[] = [];
  if (oldBuf === null && newBuf !== null) {
    out.push(`+++ b/${filePath} (added)`);
    if (newBuf.includes(0)) {
      out.push("Binary file added");
    } else {
      for (const line of newBuf.toString("utf8").split(/\r?\n/)) {
        out.push(`+${line}`);
      }
    }
    return out;
  }

  if (oldBuf !== null && newBuf === null) {
    out.push(`--- a/${filePath} (deleted)`);
    if (oldBuf.includes(0)) {
      out.push("Binary file deleted");
    } else {
      for (const line of oldBuf.toString("utf8").split(/\r?\n/)) {
        out.push(`-${line}`);
      }
    }
    return out;
  }

  if (oldBuf && newBuf) {
    out.push(`diff --reposphere a/${filePath} b/${filePath}`);
    if (oldBuf.includes(0) || newBuf.includes(0)) {
      out.push("Binary files differ");
      return out;
    }
    const oldLines = oldBuf.toString("utf8").split(/\r?\n/);
    const newLines = newBuf.toString("utf8").split(/\r?\n/);
    const maxLen = Math.max(oldLines.length, newLines.length);
    for (let i = 0; i < maxLen; i++) {
      const a = oldLines[i];
      const b = newLines[i];
      if (a === b) continue;
      if (a !== undefined) out.push(`-${a}`);
      if (b !== undefined) out.push(`+${b}`);
    }
  }
  return out;
}

export async function cmdDiff(refA?: string, refB?: string): Promise<void> {
  const repoRoot = findRepoRoot();
  const lines: string[] = [];

  if (refA && refB) {
    const aHash = resolveRefOrCommit(repoRoot, refA).commitHash;
    const bHash = resolveRefOrCommit(repoRoot, refB).commitHash;
    const treeA = getCommitTreeMap(repoRoot, aHash);
    const treeB = getCommitTreeMap(repoRoot, bHash);
    const allPaths = [...new Set([...treeA.keys(), ...treeB.keys()])].sort();

    for (const p of allPaths) {
      const eA = treeA.get(p);
      const eB = treeB.get(p);
      if (eA && eB && eA.blob === eB.blob) continue;
      const bufA = eA ? readBlobBufferVerified(repoRoot, eA.blob) : null;
      const bufB = eB ? readBlobBufferVerified(repoRoot, eB.blob) : null;
      lines.push(...renderUnifiedLines(p, bufA, bufB));
    }
  } else {
    const baseHash = refA
      ? resolveRefOrCommit(repoRoot, refA).commitHash
      : resolveHeadCommitHash(repoRoot);
    const baseTree = getCommitTreeMap(repoRoot, baseHash);
    const ignoreMatcher = createIgnoreMatcher(repoRoot);
    const workingFiles = walkWorkingFiles(repoRoot, ignoreMatcher);
    const workMap = new Map(workingFiles.map((w) => [w.relPath, w]));
    const allPaths = [...new Set([...baseTree.keys(), ...workMap.keys()])].sort();

    for (const p of allPaths) {
      const eBase = baseTree.get(p);
      const wf = workMap.get(p);
      if (eBase && wf) {
        const computed = await hashBlobFile(wf.absPath);
        if (computed.hash === eBase.blob) continue;
      }
      const bufA = eBase ? readBlobBufferVerified(repoRoot, eBase.blob) : null;
      const bufB = wf ? fs.readFileSync(wf.absPath) : null;
      if (bufA !== null || (bufB !== null && eBase !== undefined)) {
        lines.push(...renderUnifiedLines(p, bufA, bufB));
      }
    }
  }

  if (lines.length === 0) {
    console.log("No differences");
  } else {
    console.log(lines.join("\n"));
  }
}

export async function cmdPush(opts: {
  branch?: string;
  remote?: string;
}): Promise<void> {
  const repoRoot = findRepoRoot();
  const creds = loadCredentials();
  if (!creds) {
    throw new CliError(
      "NOT_LOGGED_IN",
      "Authentication required for push. Run 'reposphere login' first."
    );
  }

  const remote = resolveRemoteFromArgs(repoRoot, opts.remote, creds.apiUrl);
  const branchName = opts.branch
    ? assertValidBranchName(opts.branch)
    : getActiveBranchOrThrow(repoRoot);

  const localHead = readBranchHead(repoRoot, branchName);
  if (!localHead) {
    throw new CliError(
      "EMPTY_BRANCH",
      `Branch '${branchName}' has no local commits to push`
    );
  }

  let expectedOldHead: string | null;
  try {
    const remotePlan = await apiPullPlan({
      remote,
      token: creds.token,
      branch: branchName,
      have: null,
    });
    expectedOldHead = remotePlan.head;
  } catch (err) {
    if ((err as { code?: string }).code !== "BRANCH_NOT_FOUND") {
      throw err;
    }
    expectedOldHead = null;
  }

  if (expectedOldHead === localHead) {
    console.log(`Branch '${branchName}' is already up to date (${localHead.slice(0, 12)})`);
    return;
  }

  const commitsToPush = collectLocalAncestorChain(
    repoRoot,
    localHead,
    expectedOldHead
  );
  if (commitsToPush.length === 0) {
    console.log(`Branch '${branchName}' is already up to date`);
    return;
  }

  try {
    const init = await apiPushInit({
      remote,
      token: creds.token,
      branch: branchName,
      expectedOldHead,
      newHead: localHead,
      commits: commitsToPush,
    });

    if (init.missingBlobs.length > 0) {
      await uploadBlobsInParallel(init.missingBlobs, (hash) =>
        readBlobBufferVerified(repoRoot, hash)
      );
    }

    const finalized = await apiPushFinalize({
      remote,
      token: creds.token,
      pushId: init.pushId,
      branch: branchName,
      expectedOldHead,
      newHead: localHead,
      commits: commitsToPush,
    });

    console.log(
      `Pushed ${finalized.commitsCount} commit(s) to ${remote.owner}/${remote.name}#${finalized.branch} (${finalized.head.slice(0, 12)}, +${finalized.addedBytes} bytes)`
    );
  } catch (err) {
    if ((err as { code?: string }).code === "NON_FAST_FORWARD") {
      throw new CliError(
        "NON_FAST_FORWARD",
        `Push rejected (non-fast-forward). Run 'reposphere pull' first, then push again.`
      );
    }
    throw err;
  }
}

function isLocalCommitAncestor(
  repoRoot: string,
  descendantHash: string,
  targetAncestorHash: string
): boolean {
  const visited = new Set<string>();
  const stack = [descendantHash];
  while (stack.length > 0) {
    const h = stack.pop()!;
    if (h === targetAncestorHash) return true;
    if (visited.has(h)) continue;
    visited.add(h);
    const c = readCommit(repoRoot, h);
    if (c) {
      for (const p of c.parents) stack.push(p);
    }
  }
  return false;
}

export async function cmdPull(opts: {
  branch?: string;
  remote?: string;
}): Promise<void> {
  const repoRoot = findRepoRoot();
  const creds = loadCredentials();
  const remote = resolveRemoteFromArgs(repoRoot, opts.remote, creds?.apiUrl);
  const branchName = opts.branch
    ? assertValidBranchName(opts.branch)
    : getActiveBranchOrThrow(repoRoot);
  const localHead = readBranchHead(repoRoot, branchName);

  const plan = await apiPullPlan({
    remote,
    token: creds?.token,
    branch: branchName,
    have: localHead,
  });

  if (!plan.head || plan.head === localHead) {
    console.log(`Already up to date (${branchName})`);
    return;
  }

  if (localHead !== null && isLocalCommitAncestor(repoRoot, localHead, plan.head)) {
    console.log(`Already up to date (${branchName} is ahead of remote)`);
    return;
  }

  // Enforce fast-forward: localHead (if present) must appear as a parent of the incoming chain
  if (localHead !== null) {
    const localKnownInPlan =
      plan.commits.length > 0 &&
      (plan.commits[0]!.parents.includes(localHead) ||
        plan.commits.some((c) => c.parents.includes(localHead)));
    if (!localKnownInPlan) {
      throw new CliError(
        "NON_FAST_FORWARD",
        "Local and remote branches have diverged; fast-forward pull refused and local state left unchanged."
      );
    }
  }

  const missingHashes = plan.blobHashes.filter(
    (h) => !fs.existsSync(blobObjectPath(repoRoot, h))
  );
  if (missingHashes.length > 0) {
    const urls = await apiGetBlobDownloadUrls({
      remote,
      token: creds?.token,
      hashes: missingHashes,
    });
    await downloadAndVerifyBlobsInParallel(urls, (hash, content) =>
      storeBlobBufferVerified(repoRoot, hash, content)
    );
  }

  for (const c of plan.commits) {
    saveCommit(repoRoot, c);
  }

  const targetCommit = readCommit(repoRoot, plan.head);
  if (!targetCommit) {
    throw new CliError("COMMIT_NOT_FOUND", `Pulled head commit ${plan.head} missing`);
  }

  const { warnings } = await performCheckout({
    repoRoot,
    targetTree: targetCommit.tree,
    nextHead: { type: "ref", branch: branchName },
  });
  writeBranchHead(repoRoot, branchName, plan.head);

  for (const w of warnings) console.error(w);
  console.log(
    `Updated '${branchName}' to ${plan.head.slice(0, 12)} (${plan.commits.length} commit(s))`
  );
}

export async function cmdClone(opts: {
  remoteUrl?: string;
  directory?: string;
  branch?: string;
}): Promise<void> {
  if (!opts.remoteUrl) {
    throw new CliError("MISSING_REMOTE", "Usage: reposphere clone <url|owner/repo> [dir]");
  }

  const creds = loadCredentials();
  const remote = parseRemoteTarget(opts.remoteUrl, creds?.apiUrl);
  const targetDir = path.resolve(opts.directory || remote.name);

  if (fs.existsSync(targetDir)) {
    const entries = fs.readdirSync(targetDir);
    if (entries.length > 0) {
      throw new CliError(
        "DIRECTORY_NOT_EMPTY",
        `Destination path '${targetDir}' already exists and is not an empty directory`
      );
    }
  } else {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  const defaultBranch = assertValidBranchName(opts.branch || "main");
  initRepositoryStorage({
    targetDir,
    defaultBranch,
    remote,
  });

  // Ensure config stores parsed remote cleanly even if branch changes
  const cfg = readRepoConfig(targetDir);
  cfg.remote = remote;
  writeRepoConfig(targetDir, cfg);

  const plan = await apiPullPlan({
    remote,
    token: creds?.token,
    branch: defaultBranch,
    have: null,
  });

  if (!plan.head) {
    console.log(`Cloned empty repository ${remote.owner}/${remote.name} into ${targetDir}`);
    return;
  }

  if (plan.blobHashes.length > 0) {
    const urls = await apiGetBlobDownloadUrls({
      remote,
      token: creds?.token,
      hashes: plan.blobHashes,
    });
    await downloadAndVerifyBlobsInParallel(urls, (hash, content) =>
      storeBlobBufferVerified(targetDir, hash, content)
    );
  }

  for (const c of plan.commits) {
    saveCommit(targetDir, c);
  }

  const headCommit = readCommit(targetDir, plan.head);
  if (!headCommit) {
    throw new CliError("COMMIT_NOT_FOUND", `Cloned head commit ${plan.head} missing`);
  }

  const { warnings } = await performCheckout({
    repoRoot: targetDir,
    targetTree: headCommit.tree,
    nextHead: { type: "ref", branch: defaultBranch },
  });
  writeBranchHead(targetDir, defaultBranch, plan.head);

  for (const w of warnings) console.error(w);
  console.log(
    `Cloned ${remote.owner}/${remote.name} (${defaultBranch} at ${plan.head.slice(0, 12)}) into ${targetDir}`
  );
}
