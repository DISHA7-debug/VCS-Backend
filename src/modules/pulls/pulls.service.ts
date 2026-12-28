import type { Types } from "mongoose";
import { LIMITS } from "../../config/constants";
import { CommitModel } from "../../db/models/Commit";
import {
  PullRequestModel,
  type PullRequestDocument,
  type PullRequestState,
} from "../../db/models/PullRequest";
import { RepositoryModel } from "../../db/models/Repository";
import { ApiError } from "../../utils/apiError";
import {
  buildCursorFilter,
  clampPageLimit,
  decodeCursor,
  encodeCursor,
} from "../../utils/pagination";
import { recordAuditLog } from "../audit/audit.service";
import type { SessionMeta } from "../auth/auth.service";
import { createAndEmitNotification } from "../notifications/notifications.service";
import { extractObjectId } from "../repos/repos.service";
import {
  findRepoBranch,
  updateBranchHeadOptimistic,
  validateBranchName,
} from "../vcs/branch.service";

export interface SafePullUserDto {
  id: string;
  username: string;
  avatarUrl?: string;
}

export interface SafePullRequestDto {
  id: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  state: PullRequestState;
  sourceBranch: string;
  targetBranch: string;
  headHash: string;
  baseHash: string;
  author: SafePullUserDto | string;
  mergedBy: SafePullUserDto | string | null;
  mergedAt: Date | null;
  closedAt: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
}

type PopulatedUser = {
  _id: Types.ObjectId | string;
  username: string;
  avatarUrl?: string;
};

function mapPopulatedUser(value: PopulatedUser | Types.ObjectId | string | null | undefined) {
  if (!value) return null;
  if (typeof value === "object" && "username" in value) {
    return {
      id: String(value._id),
      username: value.username,
      ...(value.avatarUrl ? { avatarUrl: value.avatarUrl } : {}),
    };
  }
  return extractObjectId(value);
}

export function toSafePullRequestDto(
  pr: Omit<PullRequestDocument, "author" | "mergedBy"> & {
    _id: unknown;
    author: PopulatedUser | Types.ObjectId | string;
    mergedBy?: PopulatedUser | Types.ObjectId | string | null;
  }
): SafePullRequestDto {
  return {
    id: String(pr._id),
    repo: extractObjectId(pr.repo),
    number: pr.number,
    title: pr.title,
    body: pr.body ?? "",
    state: pr.state,
    sourceBranch: pr.sourceBranch,
    targetBranch: pr.targetBranch,
    headHash: pr.headHash,
    baseHash: pr.baseHash,
    author: mapPopulatedUser(pr.author)!,
    mergedBy: mapPopulatedUser(pr.mergedBy),
    mergedAt: pr.mergedAt ?? null,
    closedAt: pr.closedAt ?? null,
    createdAt: pr.createdAt,
    updatedAt: pr.updatedAt,
  };
}

/**
 * Checks whether `ancestorHash` is reachable by walking parent links backward from `descendantHash`.
 */
export async function isAncestorCommit(
  repoId: string,
  ancestorHash: string,
  descendantHash: string
): Promise<boolean> {
  if (ancestorHash === descendantHash) return true;

  const docs = await CommitModel.find({ repo: repoId })
    .select("hash parents")
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .lean<Array<{ hash: string; parents: string[] }>>();

  const parentsMap = new Map<string, string[]>();
  for (const doc of docs) {
    parentsMap.set(doc.hash, doc.parents ?? []);
  }

  const visited = new Set<string>();
  const stack = [descendantHash];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (curr === ancestorHash) return true;
    if (visited.has(curr)) continue;
    visited.add(curr);
    for (const parent of parentsMap.get(curr) ?? []) {
      if (!visited.has(parent)) {
        stack.push(parent);
      }
    }
  }
  return false;
}

export async function listRepoPullRequests(params: {
  repoId: string;
  state?: PullRequestState;
  cursor?: string;
  limit?: number;
}): Promise<{ items: SafePullRequestDto[]; nextCursor: string | null }> {
  const limit = clampPageLimit(params.limit);
  const cursorFilter = buildCursorFilter(decodeCursor(params.cursor));
  const baseFilter: Record<string, unknown> = { repo: params.repoId };
  if (params.state) {
    baseFilter.state = params.state;
  }
  const filter = cursorFilter ? { $and: [baseFilter, cursorFilter] } : baseFilter;

  const docs = await PullRequestModel.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .populate("author", "username avatarUrl")
    .populate("mergedBy", "username avatarUrl")
    .lean();

  const hasMore = docs.length > limit;
  const pageDocs = hasMore ? docs.slice(0, limit) : docs;
  const last = pageDocs[pageDocs.length - 1] as { createdAt?: Date; _id: unknown } | undefined;

  return {
    items: pageDocs.map((doc) => toSafePullRequestDto(doc as never)),
    nextCursor:
      hasMore && last?.createdAt ? encodeCursor(new Date(last.createdAt), String(last._id)) : null,
  };
}

export async function createPullRequestForRepo(params: {
  repoId: string;
  authorId: string;
  title: string;
  body?: string;
  sourceBranch: string;
  targetBranch: string;
  meta?: SessionMeta;
}): Promise<SafePullRequestDto> {
  const sourceName = validateBranchName(params.sourceBranch);
  const targetName = validateBranchName(params.targetBranch);
  if (sourceName === targetName) {
    throw ApiError.badRequest(
      "INVALID_BRANCH_PAIR",
      "Source branch and target branch must be different"
    );
  }

  const [sourceBranch, targetBranch] = await Promise.all([
    findRepoBranch(params.repoId, sourceName),
    findRepoBranch(params.repoId, targetName),
  ]);

  if (!sourceBranch) {
    throw ApiError.notFound(`Source branch '${sourceName}' not found`, "BRANCH_NOT_FOUND");
  }
  if (!targetBranch) {
    throw ApiError.notFound(`Target branch '${targetName}' not found`, "BRANCH_NOT_FOUND");
  }
  if (sourceBranch.head === targetBranch.head) {
    throw ApiError.badRequest(
      "EMPTY_PULL_REQUEST",
      "Source and target branches point to the same commit"
    );
  }

  const updatedRepo = await RepositoryModel.findOneAndUpdate(
    { _id: params.repoId },
    { $inc: { prCounter: 1 } },
    { returnDocument: "after" }
  )
    .select("prCounter owner name")
    .lean<{ prCounter: number; owner: Types.ObjectId; name: string } | null>();

  if (!updatedRepo) {
    throw ApiError.notFound("Repository not found", "NOT_FOUND");
  }

  const created = await PullRequestModel.create({
    repo: params.repoId,
    number: updatedRepo.prCounter,
    title: params.title,
    body: params.body ?? "",
    state: "open",
    sourceBranch: sourceName,
    targetBranch: targetName,
    headHash: sourceBranch.head,
    baseHash: targetBranch.head,
    author: params.authorId,
  });

  await recordAuditLog({
    actor: params.authorId,
    action: "pull_request.created",
    target: `${params.repoId}:#${created.number}`,
    ip: params.meta?.ip,
    userAgent: params.meta?.userAgent,
  });

  await createAndEmitNotification({
    recipientId: String(updatedRepo.owner),
    actorId: params.authorId,
    type: "pull_request.opened",
    title: `Opened PR #${created.number}: ${created.title}`,
    link: `/${updatedRepo.name}/pulls/${created.number}`,
  });

  const populated = await PullRequestModel.findById(created._id)
    .populate("author", "username avatarUrl")
    .populate("mergedBy", "username avatarUrl")
    .lean();

  return toSafePullRequestDto(populated as never);
}

export async function findPullRequestDocByNumber(
  repoId: string,
  prNumber: number
): Promise<PullRequestDocument | null> {
  return PullRequestModel.findOne({ repo: repoId, number: prNumber })
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .populate("author", "username avatarUrl")
    .populate("mergedBy", "username avatarUrl");
}

export async function getPullRequestDetail(pr: PullRequestDocument): Promise<{
  pullRequest: SafePullRequestDto;
  fastForwardable: boolean;
}> {
  const repoId = extractObjectId(pr.repo);
  let fastForwardable = false;

  if (pr.state === "open") {
    const [src, tgt] = await Promise.all([
      findRepoBranch(repoId, pr.sourceBranch),
      findRepoBranch(repoId, pr.targetBranch),
    ]);
    if (src && tgt && src.head !== tgt.head) {
      fastForwardable = await isAncestorCommit(repoId, tgt.head, src.head);
    }
  }

  return {
    pullRequest: toSafePullRequestDto(pr as never),
    fastForwardable,
  };
}

export async function updatePullRequestByDoc(
  pr: PullRequestDocument,
  updates: { title?: string; body?: string; state?: "open" | "closed" }
): Promise<SafePullRequestDto> {
  if (pr.state === "merged") {
    throw ApiError.conflict("Merged pull requests cannot be modified", "PR_ALREADY_MERGED");
  }

  const setFields: Record<string, unknown> = {};
  if (updates.title !== undefined) setFields.title = updates.title;
  if (updates.body !== undefined) setFields.body = updates.body;
  if (updates.state !== undefined) {
    setFields.state = updates.state;
    setFields.closedAt = updates.state === "closed" ? new Date() : null;
  }

  const updated = await PullRequestModel.findByIdAndUpdate(
    pr._id,
    { $set: setFields },
    { returnDocument: "after", runValidators: true }
  )
    .populate("author", "username avatarUrl")
    .populate("mergedBy", "username avatarUrl")
    .lean();

  if (!updated) {
    throw ApiError.notFound("Pull request not found", "NOT_FOUND");
  }
  return toSafePullRequestDto(updated as never);
}

export async function mergePullRequestFastForward(params: {
  pr: PullRequestDocument;
  actorId: string;
  meta?: SessionMeta;
}): Promise<SafePullRequestDto> {
  if (params.pr.state !== "open") {
    throw ApiError.conflict(
      `Pull request #${params.pr.number} is ${params.pr.state}`,
      "PR_NOT_OPEN"
    );
  }

  const repoId = extractObjectId(params.pr.repo);
  const [sourceBranch, targetBranch] = await Promise.all([
    findRepoBranch(repoId, params.pr.sourceBranch),
    findRepoBranch(repoId, params.pr.targetBranch),
  ]);

  if (!sourceBranch || !targetBranch) {
    throw ApiError.notFound("Source or target branch no longer exists", "BRANCH_NOT_FOUND");
  }
  if (sourceBranch.head === targetBranch.head) {
    throw ApiError.conflict(
      "Target branch is already up to date with source branch",
      "NOTHING_TO_MERGE"
    );
  }

  const canFastForward = await isAncestorCommit(repoId, targetBranch.head, sourceBranch.head);
  if (!canFastForward) {
    throw ApiError.conflict(
      `Cannot fast-forward '${targetBranch.name}' to '${sourceBranch.name}'; branches have diverged`,
      "NON_FAST_FORWARD"
    );
  }

  await updateBranchHeadOptimistic({
    repoId,
    name: targetBranch.name,
    expectedOldHead: targetBranch.head,
    newHead: sourceBranch.head,
  });

  const mergedPr = await PullRequestModel.findOneAndUpdate(
    { _id: params.pr._id, state: "open" },
    {
      $set: {
        state: "merged",
        headHash: sourceBranch.head,
        baseHash: targetBranch.head,
        mergedBy: params.actorId,
        mergedAt: new Date(),
        closedAt: null,
      },
    },
    { returnDocument: "after" }
  )
    .populate("author", "username avatarUrl")
    .populate("mergedBy", "username avatarUrl")
    .lean();

  if (!mergedPr) {
    throw ApiError.conflict("Pull request was modified concurrently", "PR_NOT_OPEN");
  }

  await recordAuditLog({
    actor: params.actorId,
    action: "pull_request.merged",
    target: `${repoId}:#${params.pr.number}`,
    ip: params.meta?.ip,
    userAgent: params.meta?.userAgent,
  });

  await createAndEmitNotification({
    recipientId: extractObjectId(params.pr.author),
    actorId: params.actorId,
    type: "pull_request.merged",
    title: `Merged PR #${params.pr.number}: ${params.pr.title}`,
  });

  return toSafePullRequestDto(mergedPr as never);
}
