import path from "node:path";
import {
  CoreValidationError,
  SHA256_HEX_REGEX,
  assertValidRepoPath,
  sortTreeEntries,
  type TreeEntry,
} from "@reposphere/core";
import { LIMITS } from "../../config/constants";
import { CommitModel, type CommitDocument } from "../../db/models/Commit";
import type { RepositoryDocument } from "../../db/models/Repository";
import {
  buildBlobObjectKey,
  createStorageProviderFromEnv,
  type StorageProvider,
} from "../../services/storage";
import { cacheGetOrSet } from "../../services/cache/redis";
import { ApiError } from "../../utils/apiError";
import { clampPageLimit, decodeCursor, encodeCursor } from "../../utils/pagination";
import { extractObjectId } from "../repos/repos.service";
import { findRepoBranch, listRepoBranches, validateBranchName } from "./branch.service";
import { getCommitByHash } from "./commit.service";

const MAX_COMPARE_INLINE_DIFF_FILES = 50;
const MAX_LCS_LINES_PER_SIDE = 2000;

export interface DiffLine {
  type: "context" | "add" | "del";
  line: string;
}

export interface TreeListingEntry {
  type: "tree" | "blob";
  name: string;
  path: string;
  mode?: "100644" | "100755";
  blob?: string;
  size?: number;
}

function normalizeWildcardPath(raw: string | string[] | undefined): string {
  if (raw === undefined) return "";
  const joined = Array.isArray(raw) ? raw.join("/") : raw;
  if (joined === "") return "";

  let decoded: string;
  try {
    decoded = decodeURIComponent(joined);
  } catch {
    throw ApiError.badRequest("INVALID_PATH", "Malformed URL-encoded path");
  }

  try {
    return assertValidRepoPath(decoded);
  } catch (err) {
    if (err instanceof CoreValidationError) {
      throw ApiError.badRequest("INVALID_PATH", err.message);
    }
    throw err;
  }
}

export function isBinaryBuffer(buf: Buffer): boolean {
  const sample = buf.subarray(0, 8192);
  if (sample.includes(0)) {
    return true;
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample);
    return false;
  } catch {
    return true;
  }
}

function sanitizeAttachmentFilename(filePath: string): string {
  const base = path.posix.basename(filePath).replace(/[^A-Za-z0-9._-]/g, "_");
  return base || "blob";
}

function collectBranchReachableHashes(
  headHash: string,
  allCommitsByHash: Map<string, { hash: string; parents: string[] }>
): string[] {
  const reachable: string[] = [];
  const visited = new Set<string>();
  const stack = [headHash];

  while (stack.length > 0) {
    const hash = stack.pop()!;
    if (visited.has(hash)) continue;
    visited.add(hash);

    const c = allCommitsByHash.get(hash);
    if (!c) continue;
    reachable.push(hash);

    for (const parent of c.parents) {
      if (!visited.has(parent)) {
        stack.push(parent);
      }
    }
  }

  return reachable;
}

export async function listBranchesForRead(repo: RepositoryDocument) {
  const repoId = extractObjectId(repo._id);
  const branches = await listRepoBranches(repoId);
  return {
    items: branches.map((b) => ({
      name: b.name,
      head: b.head,
      protected: b.protected,
      updatedAt: b.updatedAt,
    })),
  };
}

export async function resolveCommitAtRef(params: {
  repo: RepositoryDocument;
  ref: string;
}): Promise<{ commit: CommitDocument; resolvedRef: string }> {
  const repoId = extractObjectId(params.repo._id);
  const trimmed = params.ref.trim();

  if (SHA256_HEX_REGEX.test(trimmed)) {
    const commit = await getCommitByHash(repoId, trimmed);
    if (!commit) {
      throw ApiError.notFound(`Commit '${trimmed}' not found`, "COMMIT_NOT_FOUND");
    }
    return { commit, resolvedRef: trimmed };
  }

  const branchName = validateBranchName(trimmed);
  const branch = await findRepoBranch(repoId, branchName);
  if (!branch) {
    throw ApiError.notFound(`Branch '${branchName}' not found`, "BRANCH_NOT_FOUND");
  }

  const commit = await getCommitByHash(repoId, branch.head);
  if (!commit) {
    throw ApiError.notFound(`Head commit for '${branchName}' not found`, "COMMIT_NOT_FOUND");
  }
  return { commit, resolvedRef: branch.name };
}

export async function listRepoBranchCommits(params: {
  repo: RepositoryDocument;
  branch?: string;
  cursor?: string;
  limit?: number;
}) {
  const repoId = extractObjectId(params.repo._id);
  const limit = clampPageLimit(params.limit);
  const branchName = validateBranchName(params.branch ?? params.repo.defaultBranch);

  const branch = await findRepoBranch(repoId, branchName);
  if (!branch) {
    if (!params.branch || branchName === params.repo.defaultBranch) {
      return { branch: branchName, items: [], nextCursor: null };
    }
    throw ApiError.notFound(`Branch '${branchName}' not found`, "BRANCH_NOT_FOUND");
  }

  // Resolve commits reachable from this branch's head
  const graphDocs = await CommitModel.find({ repo: repoId })
    .select("hash parents")
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .lean<Array<{ hash: string; parents: string[] }>>();
  const byHash = new Map(graphDocs.map((c) => [c.hash, c]));
  const reachableHashes = collectBranchReachableHashes(branch.head, byHash);

  if (reachableHashes.length === 0) {
    return { branch: branch.name, items: [], nextCursor: null };
  }

  const decoded = decodeCursor(params.cursor);
  const baseFilter: Record<string, unknown> = {
    repo: repoId,
    hash: { $in: reachableHashes },
  };
  if (decoded) {
    baseFilter.$or = [
      { committedAt: { $lt: decoded.createdAt } },
      { committedAt: decoded.createdAt, _id: { $lt: decoded.id } },
    ];
  }

  const docs = await CommitModel.find(baseFilter)
    .select("-tree")
    .sort({ committedAt: -1, _id: -1 })
    .limit(limit + 1)
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .lean();

  const hasMore = docs.length > limit;
  const pageDocs = hasMore ? docs.slice(0, limit) : docs;
  const last = pageDocs[pageDocs.length - 1] as { committedAt?: Date; _id: unknown } | undefined;

  return {
    branch: branch.name,
    items: pageDocs.map((d) => ({
      hash: d.hash,
      parents: d.parents,
      treeHash: d.treeHash,
      author: {
        name: d.author.name,
        email: d.author.email,
        timestampSeconds: d.author.timestampSeconds,
      },
      message: d.message,
      committedAt: d.committedAt,
    })),
    nextCursor:
      hasMore && last?.committedAt
        ? encodeCursor(new Date(last.committedAt), String(last._id))
        : null,
  };
}

export async function getRepoCommitDetail(params: { repo: RepositoryDocument; hash: string }) {
  const repoId = extractObjectId(params.repo._id);
  if (SHA256_HEX_REGEX.test(params.hash)) {
    return cacheGetOrSet(`rs:commit:v1:${repoId}:${params.hash}`, 300, async () => {
      const commit = await getCommitByHash(repoId, params.hash);
      if (!commit) {
        throw ApiError.notFound(`Commit '${params.hash}' not found`, "COMMIT_NOT_FOUND");
      }

      return {
        commit: {
          hash: commit.hash,
          parents: commit.parents,
          treeHash: commit.treeHash,
          tree: commit.tree,
          author: {
            name: commit.author.name,
            email: commit.author.email,
            timestampSeconds: commit.author.timestampSeconds,
          },
          message: commit.message,
          committedAt: commit.committedAt,
        },
      };
    });
  }

  const commit = await getCommitByHash(repoId, params.hash);
  if (!commit) {
    throw ApiError.notFound(`Commit '${params.hash}' not found`, "COMMIT_NOT_FOUND");
  }

  return {
    commit: {
      hash: commit.hash,
      parents: commit.parents,
      treeHash: commit.treeHash,
      tree: commit.tree,
      author: {
        name: commit.author.name,
        email: commit.author.email,
        timestampSeconds: commit.author.timestampSeconds,
      },
      message: commit.message,
      committedAt: commit.committedAt,
    },
  };
}

export async function readRepoTree(params: {
  repo: RepositoryDocument;
  ref: string;
  rawPath?: string | string[];
}) {
  const repoId = extractObjectId(params.repo._id);
  const subPath = normalizeWildcardPath(params.rawPath);
  const { commit, resolvedRef } = await resolveCommitAtRef({
    repo: params.repo,
    ref: params.ref,
  });

  const cachedTree = await cacheGetOrSet(
    `rs:tree:v1:${repoId}:${commit.hash}:${subPath}`,
    300,
    async () => {
      const prefix = subPath ? `${subPath}/` : "";
      const dirs = new Set<string>();
      const files: TreeListingEntry[] = [];

      for (const entry of sortTreeEntries(commit.tree)) {
        if (prefix && !entry.path.startsWith(prefix)) {
          continue;
        }
        const rest = prefix ? entry.path.slice(prefix.length) : entry.path;
        const slashIdx = rest.indexOf("/");
        if (slashIdx === -1) {
          files.push({
            type: "blob",
            name: rest,
            path: entry.path,
            mode: entry.mode,
            blob: entry.blob,
            size: entry.size,
          });
        } else {
          const dirName = rest.slice(0, slashIdx);
          dirs.add(dirName);
        }
      }

      if (subPath && dirs.size === 0 && files.length === 0) {
        throw ApiError.notFound(`Tree path '${subPath}' not found`, "PATH_NOT_FOUND");
      }

      const dirEntries: TreeListingEntry[] = [...dirs]
        .sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")))
        .map((dirName) => ({
          type: "tree",
          name: dirName,
          path: prefix ? `${prefix}${dirName}` : dirName,
        }));

      return {
        treeHash: commit.treeHash,
        entries: [...dirEntries, ...files],
      };
    }
  );

  return {
    ref: resolvedRef,
    commitHash: commit.hash,
    treeHash: cachedTree.treeHash,
    path: subPath,
    entries: cachedTree.entries,
  };
}

export async function readRepoBlob(params: {
  repo: RepositoryDocument;
  ref: string;
  rawPath: string | string[];
  download?: boolean;
  storage?: StorageProvider;
}) {
  const repoId = extractObjectId(params.repo._id);
  const filePath = normalizeWildcardPath(params.rawPath);
  if (!filePath) {
    throw ApiError.badRequest("INVALID_PATH", "Blob path is required");
  }

  const { commit, resolvedRef } = await resolveCommitAtRef({
    repo: params.repo,
    ref: params.ref,
  });

  const entry = commit.tree.find((t) => t.path === filePath);
  if (!entry) {
    throw ApiError.notFound(`File '${filePath}' not found at '${params.ref}'`, "BLOB_NOT_FOUND");
  }

  const storage = params.storage ?? createStorageProviderFromEnv();
  const key = buildBlobObjectKey(repoId, entry.blob);
  const filename = sanitizeAttachmentFilename(entry.path);

  const urlTtlSeconds = Math.min(
    LIMITS.PRESIGNED_URL_TTL_SECONDS,
    storage.maxPresignedUrlTtlSeconds ?? LIMITS.PRESIGNED_URL_TTL_SECONDS
  );

  const buildPresignedPayload = async (binary: boolean | null) => {
    const getUrl = await storage.getPresignedGetUrl(key, {
      expiresInSeconds: urlTtlSeconds,
      responseContentDisposition: `attachment; filename="${filename}"`,
      responseContentType: "application/octet-stream",
    });
    return {
      mode: "presigned" as const,
      ref: resolvedRef,
      commitHash: commit.hash,
      path: entry.path,
      blob: entry.blob,
      fileMode: entry.mode,
      size: entry.size,
      binary,
      filename,
      getUrl,
      expiresInSeconds: urlTtlSeconds,
    };
  };

  if (params.download || entry.size > LIMITS.INLINE_BLOB_PREVIEW_BYTES) {
    return buildPresignedPayload(entry.size > LIMITS.INLINE_BLOB_PREVIEW_BYTES ? null : null);
  }

  const inlineBlob = await cacheGetOrSet(
    `rs:blob:v1:${repoId}:${entry.blob}`,
    300,
    async (): Promise<{ binary: boolean; content?: string }> => {
      const bytes = await storage.get(key);
      if (!bytes) {
        throw ApiError.notFound("Blob payload not found in object storage", "BLOB_NOT_FOUND");
      }
      if (isBinaryBuffer(bytes)) {
        return { binary: true };
      }
      return { binary: false, content: bytes.toString("utf8") };
    }
  );

  if (inlineBlob.binary || inlineBlob.content === undefined) {
    return buildPresignedPayload(true);
  }

  return {
    mode: "inline" as const,
    ref: resolvedRef,
    commitHash: commit.hash,
    path: entry.path,
    blob: entry.blob,
    fileMode: entry.mode,
    size: entry.size,
    binary: false,
    encoding: "utf-8" as const,
    filename,
    content: inlineBlob.content,
  };
}

function computeLineDiff(
  oldText: string,
  newText: string
): { additions: number; deletions: number; lines: DiffLine[]; truncated: boolean } {
  const a = oldText.split(/\r?\n/);
  const b = newText.split(/\r?\n/);

  if (a.length > MAX_LCS_LINES_PER_SIDE || b.length > MAX_LCS_LINES_PER_SIDE) {
    return {
      additions: b.length,
      deletions: a.length,
      lines: [],
      truncated: true,
    };
  }

  const m = a.length;
  const n = b.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));

  for (let i = m - 1; i >= 0; i--) {
    const row = dp[i]!;
    const nextRow = dp[i + 1]!;
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        row[j] = 1 + nextRow[j + 1]!;
      } else {
        row[j] = Math.max(nextRow[j]!, row[j + 1]!);
      }
    }
  }

  const lines: DiffLine[] = [];
  let i = 0;
  let j = 0;
  let additions = 0;
  let deletions = 0;

  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push({ type: "context", line: a[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      lines.push({ type: "del", line: a[i]! });
      deletions++;
      i++;
    } else {
      lines.push({ type: "add", line: b[j]! });
      additions++;
      j++;
    }
  }
  while (i < m) {
    lines.push({ type: "del", line: a[i++]! });
    deletions++;
  }
  while (j < n) {
    lines.push({ type: "add", line: b[j++]! });
    additions++;
  }

  return { additions, deletions, lines, truncated: false };
}

export async function compareRepoRefs(params: {
  repo: RepositoryDocument;
  range: string;
  storage?: StorageProvider;
}) {
  const parts = params.range.split("...");
  if (parts.length !== 2 || !parts[0]?.trim() || !parts[1]?.trim()) {
    throw ApiError.badRequest(
      "INVALID_COMPARE_RANGE",
      "Compare range must be formatted as '<base>...<head>'"
    );
  }

  const [baseRef, headRef] = [parts[0].trim(), parts[1].trim()];
  const [{ commit: baseCommit }, { commit: headCommit }] = await Promise.all([
    resolveCommitAtRef({ repo: params.repo, ref: baseRef }),
    resolveCommitAtRef({ repo: params.repo, ref: headRef }),
  ]);

  const repoId = extractObjectId(params.repo._id);
  const storage = params.storage ?? createStorageProviderFromEnv();

  const computedDiff = await cacheGetOrSet(
    `rs:diff:v1:${repoId}:${baseCommit.hash}:${headCommit.hash}`,
    300,
    async () => {
      const baseMap = new Map<string, TreeEntry>(baseCommit.tree.map((e) => [e.path, e]));
      const headMap = new Map<string, TreeEntry>(headCommit.tree.map((e) => [e.path, e]));
      const allPaths = [...new Set([...baseMap.keys(), ...headMap.keys()])].sort((a, b) =>
        Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))
      );

      const added: Array<{ path: string; mode: string; blob: string; size: number }> = [];
      const removed: Array<{ path: string; mode: string; blob: string; size: number }> = [];
      const modified: Array<{
        path: string;
        oldBlob: string;
        newBlob: string;
        oldMode: string;
        newMode: string;
        oldSize: number;
        newSize: number;
        binary: boolean;
        truncated: boolean;
        additions: number;
        deletions: number;
        lines: DiffLine[];
      }> = [];

      let inlineDiffCount = 0;

      for (const p of allPaths) {
        const bEntry = baseMap.get(p);
        const hEntry = headMap.get(p);

        if (!bEntry && hEntry) {
          added.push({
            path: hEntry.path,
            mode: hEntry.mode,
            blob: hEntry.blob,
            size: hEntry.size,
          });
          continue;
        }

        if (bEntry && !hEntry) {
          removed.push({
            path: bEntry.path,
            mode: bEntry.mode,
            blob: bEntry.blob,
            size: bEntry.size,
          });
          continue;
        }

        if (bEntry && hEntry && (bEntry.blob !== hEntry.blob || bEntry.mode !== hEntry.mode)) {
          if (bEntry.blob === hEntry.blob) {
            modified.push({
              path: p,
              oldBlob: bEntry.blob,
              newBlob: hEntry.blob,
              oldMode: bEntry.mode,
              newMode: hEntry.mode,
              oldSize: bEntry.size,
              newSize: hEntry.size,
              binary: false,
              truncated: false,
              additions: 0,
              deletions: 0,
              lines: [],
            });
            continue;
          }

          const withinCap =
            bEntry.size <= LIMITS.INLINE_BLOB_PREVIEW_BYTES &&
            hEntry.size <= LIMITS.INLINE_BLOB_PREVIEW_BYTES &&
            inlineDiffCount < MAX_COMPARE_INLINE_DIFF_FILES;

          if (!withinCap) {
            modified.push({
              path: p,
              oldBlob: bEntry.blob,
              newBlob: hEntry.blob,
              oldMode: bEntry.mode,
              newMode: hEntry.mode,
              oldSize: bEntry.size,
              newSize: hEntry.size,
              binary: false,
              truncated: true,
              additions: 0,
              deletions: 0,
              lines: [],
            });
            continue;
          }

          const [bufA, bufB] = await Promise.all([
            storage.get(buildBlobObjectKey(repoId, bEntry.blob)),
            storage.get(buildBlobObjectKey(repoId, hEntry.blob)),
          ]);

          if (!bufA || !bufB || isBinaryBuffer(bufA) || isBinaryBuffer(bufB)) {
            modified.push({
              path: p,
              oldBlob: bEntry.blob,
              newBlob: hEntry.blob,
              oldMode: bEntry.mode,
              newMode: hEntry.mode,
              oldSize: bEntry.size,
              newSize: hEntry.size,
              binary: Boolean(bufA && bufB && (isBinaryBuffer(bufA) || isBinaryBuffer(bufB))),
              truncated: false,
              additions: 0,
              deletions: 0,
              lines: [],
            });
            continue;
          }

          inlineDiffCount++;
          const diff = computeLineDiff(bufA.toString("utf8"), bufB.toString("utf8"));
          modified.push({
            path: p,
            oldBlob: bEntry.blob,
            newBlob: hEntry.blob,
            oldMode: bEntry.mode,
            newMode: hEntry.mode,
            oldSize: bEntry.size,
            newSize: hEntry.size,
            binary: false,
            truncated: diff.truncated,
            additions: diff.additions,
            deletions: diff.deletions,
            lines: diff.lines,
          });
        }
      }

      return { added, removed, modified };
    }
  );

  return {
    baseCommit: {
      hash: baseCommit.hash,
      treeHash: baseCommit.treeHash,
      message: baseCommit.message,
      committedAt: baseCommit.committedAt,
    },
    headCommit: {
      hash: headCommit.hash,
      treeHash: headCommit.treeHash,
      message: headCommit.message,
      committedAt: headCommit.committedAt,
    },
    added: computedDiff.added,
    removed: computedDiff.removed,
    modified: computedDiff.modified,
  };
}
