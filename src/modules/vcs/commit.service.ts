import {
  CoreValidationError,
  assertSha256Hex,
  hashCommit,
  hashTree,
  validateTreeEntries,
  type TreeEntry,
} from "@reposphere/core";
import { LIMITS } from "../../config/constants";
import { CommitModel, type CommitDocument } from "../../db/models/Commit";
import { ApiError } from "../../utils/apiError";
import {
  buildCursorFilter,
  clampPageLimit,
  decodeCursor,
  encodeCursor,
} from "../../utils/pagination";

export interface CommitPayloadInput {
  hash: string;
  parents: string[];
  treeHash: string;
  tree: TreeEntry[];
  author: {
    name: string;
    email: string;
    timestampSeconds: number;
  };
  message: string;
}

export interface VerifiedCommitData {
  hash: string;
  parents: string[];
  treeHash: string;
  tree: TreeEntry[];
  author: {
    name: string;
    email: string;
    timestampSeconds: number;
  };
  message: string;
  committedAt: Date;
}

export function verifyAndNormalizeCommit(
  input: CommitPayloadInput
): VerifiedCommitData {
  try {
    const claimedHash = assertSha256Hex(input.hash, "commit hash");
    const claimedTreeHash = assertSha256Hex(input.treeHash, "treeHash");
    const normalizedTree = validateTreeEntries(input.tree);
    const computedTreeHash = hashTree(normalizedTree);

    if (computedTreeHash !== claimedTreeHash) {
      throw ApiError.badRequest(
        "HASH_MISMATCH",
        `Tree hash mismatch for commit ${claimedHash}`
      );
    }

    const computedCommitHash = hashCommit({
      treeHash: computedTreeHash,
      parents: input.parents,
      authorName: input.author.name,
      authorEmail: input.author.email,
      timestampSeconds: input.author.timestampSeconds,
      message: input.message,
    });

    if (computedCommitHash !== claimedHash) {
      throw ApiError.badRequest(
        "HASH_MISMATCH",
        `Commit hash mismatch: expected ${computedCommitHash}, got ${claimedHash}`
      );
    }

    return {
      hash: claimedHash,
      parents: [...input.parents],
      treeHash: computedTreeHash,
      tree: normalizedTree,
      author: {
        name: input.author.name,
        email: input.author.email,
        timestampSeconds: input.author.timestampSeconds,
      },
      message: input.message,
      committedAt: new Date(input.author.timestampSeconds * 1000),
    };
  } catch (err) {
    if (err instanceof CoreValidationError) {
      throw ApiError.badRequest(err.code, err.message);
    }
    throw err;
  }
}

export async function insertCommitsIdempotently(
  repoId: string,
  commits: readonly CommitPayloadInput[],
  actorUserId?: string | null
): Promise<{ hashes: string[]; insertedCount: number }> {
  const verified = commits.map(verifyAndNormalizeCommit);
  let insertedCount = 0;

  for (const c of verified) {
    const res = await CommitModel.findOneAndUpdate(
      { repo: repoId, hash: c.hash },
      {
        $setOnInsert: {
          repo: repoId,
          hash: c.hash,
          parents: c.parents,
          treeHash: c.treeHash,
          tree: c.tree,
          author: {
            user: actorUserId ?? null,
            name: c.author.name,
            email: c.author.email,
            timestampSeconds: c.author.timestampSeconds,
          },
          message: c.message,
          committedAt: c.committedAt,
        },
      },
      { upsert: true, returnDocument: "after", includeResultMetadata: true }
    );
    if (!res.lastErrorObject?.updatedExisting) {
      insertedCount++;
    }
  }

  return { hashes: verified.map((c) => c.hash), insertedCount };
}

export async function findKnownCommitHashes(
  repoId: string,
  hashes: readonly string[]
): Promise<Set<string>> {
  if (hashes.length === 0) return new Set();
  const docs = await CommitModel.find({
    repo: repoId,
    hash: { $in: [...hashes] },
  })
    .select("hash")
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .lean<Array<{ hash: string }>>();

  return new Set(docs.map((d) => d.hash));
}

export async function getCommitByHash(
  repoId: string,
  hash: string
): Promise<CommitDocument | null> {
  return CommitModel.findOne({ repo: repoId, hash }).maxTimeMS(
    LIMITS.QUERY_MAX_TIME_MS
  );
}

export async function listRepoCommits(params: {
  repoId: string;
  cursor?: string;
  limit?: number;
}) {
  const limit = clampPageLimit(params.limit);
  const decoded = decodeCursor(params.cursor);
  const cursorFilter = buildCursorFilter(decoded);

  const filter = cursorFilter
    ? { $and: [{ repo: params.repoId }, cursorFilter] }
    : { repo: params.repoId };

  const docs = await CommitModel.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .lean();

  const hasMore = docs.length > limit;
  const pageDocs = hasMore ? docs.slice(0, limit) : docs;
  const last = pageDocs[pageDocs.length - 1] as
    | { createdAt?: Date; _id: unknown }
    | undefined;

  return {
    items: pageDocs,
    nextCursor:
      hasMore && last?.createdAt
        ? encodeCursor(new Date(last.createdAt), String(last._id))
        : null,
  };
}
