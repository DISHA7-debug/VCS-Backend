import type { Types } from "mongoose";
import { LIMITS } from "../../config/constants";
import { IssueModel, type IssueDocument } from "../../db/models/Issue";
import { IssueCommentModel, type IssueCommentDocument } from "../../db/models/IssueComment";
import { RepositoryModel } from "../../db/models/Repository";
import { ApiError } from "../../utils/apiError";
import {
  buildCursorFilter,
  clampPageLimit,
  decodeCursor,
  encodeCursor,
} from "../../utils/pagination";
import { createAndEmitNotification } from "../notifications/notifications.service";
import { extractObjectId } from "../repos/repos.service";

export interface SafeIssueAuthorDto {
  id: string;
  username: string;
  avatarUrl?: string;
}

export interface SafeIssueDto {
  id: string;
  repo: string;
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  author: SafeIssueAuthorDto | string;
  assignees: string[];
  labels: string[];
  closedAt: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
}

type PopulatedAuthor = {
  _id: Types.ObjectId | string;
  username: string;
  avatarUrl?: string;
};

export function toSafeIssueDto(
  issue: Omit<IssueDocument, "author"> & {
    _id: unknown;
    author: PopulatedAuthor | Types.ObjectId | string;
  }
): SafeIssueDto {
  const authorField =
    typeof issue.author === "object" && issue.author !== null && "username" in issue.author
      ? {
          id: String(issue.author._id),
          username: issue.author.username,
          ...(issue.author.avatarUrl ? { avatarUrl: issue.author.avatarUrl } : {}),
        }
      : extractObjectId(issue.author);

  return {
    id: String(issue._id),
    repo: extractObjectId(issue.repo),
    number: issue.number,
    title: issue.title,
    body: issue.body ?? "",
    state: issue.state,
    author: authorField,
    assignees: (issue.assignees ?? []).map((a) => extractObjectId(a)),
    labels: issue.labels ?? [],
    closedAt: issue.closedAt ?? null,
    createdAt: issue.createdAt,
    updatedAt: issue.updatedAt,
  };
}

export async function listRepoIssues(params: {
  repoId: string;
  state?: "open" | "closed";
  cursor?: string;
  limit?: number;
}): Promise<{ items: SafeIssueDto[]; nextCursor: string | null }> {
  const limit = clampPageLimit(params.limit);
  const decoded = decodeCursor(params.cursor);
  const cursorFilter = buildCursorFilter(decoded);

  const baseFilter: Record<string, unknown> = { repo: params.repoId };
  if (params.state) {
    baseFilter.state = params.state;
  }

  const filter = cursorFilter ? { $and: [baseFilter, cursorFilter] } : baseFilter;

  const docs = await IssueModel.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .populate("author", "username avatarUrl")
    .lean();

  const hasMore = docs.length > limit;
  const pageDocs = hasMore ? docs.slice(0, limit) : docs;
  const last = pageDocs[pageDocs.length - 1] as { createdAt?: Date; _id: unknown } | undefined;

  return {
    items: pageDocs.map((doc) => toSafeIssueDto(doc as never)),
    nextCursor:
      hasMore && last?.createdAt ? encodeCursor(new Date(last.createdAt), String(last._id)) : null,
  };
}

export async function createIssueForRepo(params: {
  repoId: string;
  authorId: string;
  title: string;
  body?: string;
  labels?: string[];
  assignees?: string[];
}): Promise<SafeIssueDto> {
  const updatedRepo = await RepositoryModel.findOneAndUpdate(
    { _id: params.repoId },
    { $inc: { issueCounter: 1, openIssueCount: 1 } },
    { returnDocument: "after" }
  )
    .select("issueCounter")
    .lean<{ issueCounter: number } | null>();

  if (!updatedRepo) {
    throw ApiError.notFound("Repository not found", "NOT_FOUND");
  }

  const issue = await IssueModel.create({
    repo: params.repoId,
    number: updatedRepo.issueCounter,
    title: params.title,
    body: params.body ?? "",
    state: "open",
    author: params.authorId,
    labels: params.labels ?? [],
    assignees: params.assignees ?? [],
    closedAt: null,
  });

  const populated = await IssueModel.findById(issue._id)
    .populate("author", "username avatarUrl")
    .lean();

  return toSafeIssueDto(populated as never);
}

export async function findIssueDocByNumber(
  repoId: string,
  issueNumber: number
): Promise<IssueDocument | null> {
  return IssueModel.findOne({ repo: repoId, number: issueNumber })
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .populate("author", "username avatarUrl");
}

export async function updateIssueByDoc(
  issue: IssueDocument,
  updates: {
    title?: string;
    body?: string;
    state?: "open" | "closed";
    labels?: string[];
    assignees?: string[];
  }
): Promise<SafeIssueDto> {
  const setFields: Record<string, unknown> = {};
  if (updates.title !== undefined) setFields.title = updates.title;
  if (updates.body !== undefined) setFields.body = updates.body;
  if (updates.labels !== undefined) setFields.labels = updates.labels;
  if (updates.assignees !== undefined) setFields.assignees = updates.assignees;

  let openCountDelta = 0;
  if (updates.state !== undefined && updates.state !== issue.state) {
    setFields.state = updates.state;
    if (updates.state === "closed") {
      setFields.closedAt = new Date();
      openCountDelta = -1;
    } else {
      setFields.closedAt = null;
      openCountDelta = 1;
    }
  }

  const updated = await IssueModel.findByIdAndUpdate(
    issue._id,
    { $set: setFields },
    { returnDocument: "after", runValidators: true }
  )
    .populate("author", "username avatarUrl")
    .lean();

  if (!updated) {
    throw ApiError.notFound("Issue not found", "NOT_FOUND");
  }

  if (openCountDelta !== 0) {
    const filter =
      openCountDelta < 0 ? { _id: issue.repo, openIssueCount: { $gt: 0 } } : { _id: issue.repo };
    await RepositoryModel.updateOne(filter, {
      $inc: { openIssueCount: openCountDelta },
    });
  }

  return toSafeIssueDto(updated as never);
}

export async function deleteIssueByDoc(issue: IssueDocument): Promise<void> {
  await Promise.all([
    IssueModel.deleteOne({ _id: issue._id }),
    IssueCommentModel.deleteMany({ issue: issue._id }),
  ]);
  if (issue.state === "open") {
    await RepositoryModel.updateOne(
      { _id: issue.repo, openIssueCount: { $gt: 0 } },
      { $inc: { openIssueCount: -1 } }
    );
  }
}

export interface SafeIssueCommentDto {
  id: string;
  issue: string;
  repo: string;
  author: SafeIssueAuthorDto | string;
  body: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export function toSafeIssueCommentDto(
  comment: Omit<IssueCommentDocument, "author"> & {
    _id: unknown;
    author: PopulatedAuthor | Types.ObjectId | string;
  }
): SafeIssueCommentDto {
  const authorField =
    typeof comment.author === "object" && comment.author !== null && "username" in comment.author
      ? {
          id: String(comment.author._id),
          username: comment.author.username,
          ...(comment.author.avatarUrl ? { avatarUrl: comment.author.avatarUrl } : {}),
        }
      : extractObjectId(comment.author);

  return {
    id: String(comment._id),
    issue: extractObjectId(comment.issue),
    repo: extractObjectId(comment.repo),
    author: authorField,
    body: comment.body,
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
  };
}

export async function listIssueComments(params: {
  issueId: string;
  cursor?: string;
  limit?: number;
}): Promise<{ items: SafeIssueCommentDto[]; nextCursor: string | null }> {
  const limit = clampPageLimit(params.limit);
  const decoded = decodeCursor(params.cursor);
  const filter: Record<string, unknown> = decoded
    ? {
        $and: [
          { issue: params.issueId },
          {
            $or: [
              { createdAt: { $gt: decoded.createdAt } },
              { createdAt: decoded.createdAt, _id: { $gt: decoded.id } },
            ],
          },
        ],
      }
    : { issue: params.issueId };

  const docs = await IssueCommentModel.find(filter)
    .sort({ createdAt: 1, _id: 1 })
    .limit(limit + 1)
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .populate("author", "username avatarUrl")
    .lean();

  const hasMore = docs.length > limit;
  const pageDocs = hasMore ? docs.slice(0, limit) : docs;
  const last = pageDocs[pageDocs.length - 1] as { createdAt?: Date; _id: unknown } | undefined;

  return {
    items: pageDocs.map((doc) => toSafeIssueCommentDto(doc as never)),
    nextCursor:
      hasMore && last?.createdAt ? encodeCursor(new Date(last.createdAt), String(last._id)) : null,
  };
}

export async function createIssueComment(params: {
  repoId: string;
  issueId: string;
  authorId: string;
  body: string;
  notifyRecipients?: string[];
  issueNumber?: number;
  issueTitle?: string;
}): Promise<SafeIssueCommentDto> {
  const created = await IssueCommentModel.create({
    repo: params.repoId,
    issue: params.issueId,
    author: params.authorId,
    body: params.body,
  });

  const populated = await IssueCommentModel.findById(created._id)
    .populate("author", "username avatarUrl")
    .lean();

  const recipients = new Set(params.notifyRecipients ?? []);
  for (const recipientId of recipients) {
    await createAndEmitNotification({
      recipientId,
      actorId: params.authorId,
      type: "issue.commented",
      title: params.issueNumber
        ? `Commented on issue #${params.issueNumber}: ${params.issueTitle ?? ""}`.trim()
        : "Commented on an issue",
    });
  }

  return toSafeIssueCommentDto(populated as never);
}

export async function findIssueCommentDoc(
  issueId: string,
  commentId: string
): Promise<IssueCommentDocument | null> {
  return IssueCommentModel.findOne({ _id: commentId, issue: issueId }).maxTimeMS(
    LIMITS.QUERY_MAX_TIME_MS
  );
}

export async function deleteIssueCommentByDoc(comment: IssueCommentDocument): Promise<void> {
  await IssueCommentModel.deleteOne({ _id: comment._id });
}
