import type { Request, Response } from "express";
import { LIMITS } from "../src/config/constants";
import { IssueModel } from "../src/db/models/Issue";
import { RepositoryModel } from "../src/db/models/Repository";
import { assertRepoPermission } from "../src/middleware/authorize";
import {
  createIssueForRepo,
  deleteIssueByDoc,
  toSafeIssueDto,
  updateIssueByDoc,
  type SafeIssueDto,
} from "../src/modules/issues/issues.service";
import { extractObjectId, toPolicyRepo } from "../src/modules/repos/repos.service";
import { can } from "../src/policies/repoPolicy";
import { ApiError } from "../src/utils/apiError";

function markDeprecated(res: Response): void {
  res.setHeader("Deprecation", "true");
  res.setHeader("Link", '</api/v1/repos>; rel="successor-version"');
}

function toLegacyIssueShape(dto: SafeIssueDto) {
  return {
    _id: dto.id,
    title: dto.title,
    description: dto.body,
    status: dto.state,
    number: dto.number,
    repository: dto.repo,
    author: dto.author,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
  };
}

export async function createIssue(req: Request, res: Response): Promise<void> {
  markDeprecated(res);
  const repoId = req.body.repoId || req.body.repository;
  if (!repoId) {
    throw ApiError.badRequest("VALIDATION_ERROR", "repoId is required");
  }

  const repo = await RepositoryModel.findById(repoId);
  if (!repo) {
    throw ApiError.notFound("Repository not found!", "NOT_FOUND");
  }

  assertRepoPermission(req.user, "issue:create", toPolicyRepo(repo));

  const created = await createIssueForRepo({
    repoId: String(repo._id),
    authorId: req.user!.id,
    title: req.body.title,
    body: req.body.description,
  });

  res.status(201).json(toLegacyIssueShape(created));
}

export async function updateIssueById(req: Request, res: Response): Promise<void> {
  markDeprecated(res);
  const issue = await IssueModel.findById(req.params.id);
  if (!issue) {
    throw ApiError.notFound("Issue not found!", "NOT_FOUND");
  }

  const repo = await RepositoryModel.findById(issue.repo);
  if (!repo) {
    throw ApiError.notFound("Repository not found!", "NOT_FOUND");
  }

  assertRepoPermission(req.user, "issue:edit_own", toPolicyRepo(repo), {
    author: extractObjectId(issue.author),
  });

  const updated = await updateIssueByDoc(issue, {
    title: req.body.title,
    body: req.body.description,
    state: req.body.status,
  });

  res.status(200).json({
    message: "Issue updated!",
    issue: toLegacyIssueShape(updated),
  });
}

export async function deleteIssueById(req: Request, res: Response): Promise<void> {
  markDeprecated(res);
  const issue = await IssueModel.findById(req.params.id);
  if (!issue) {
    throw ApiError.notFound("Issue not found!", "NOT_FOUND");
  }

  const repo = await RepositoryModel.findById(issue.repo);
  if (!repo) {
    throw ApiError.notFound("Repository not found!", "NOT_FOUND");
  }

  assertRepoPermission(req.user, "issue:edit_own", toPolicyRepo(repo), {
    author: extractObjectId(issue.author),
  });

  await deleteIssueByDoc(issue);
  res.status(200).json({ message: "Issue deleted!" });
}

export async function getAllIssues(req: Request, res: Response): Promise<void> {
  markDeprecated(res);
  const issues = await IssueModel.find({})
    .sort({ createdAt: -1 })
    .limit(LIMITS.PAGE_MAX_LIMIT)
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .populate("repo", "owner visibility collaborators")
    .populate("author", "username avatarUrl")
    .lean();

  const visible = issues.filter((issue) => {
    const repoObj = (issue as { repo?: unknown }).repo;
    if (!repoObj || typeof repoObj !== "object" || !("owner" in repoObj)) {
      return false;
    }
    return can(req.user, "repo:view", toPolicyRepo(repoObj as never));
  });

  res
    .status(200)
    .json(visible.map((issue) => toLegacyIssueShape(toSafeIssueDto(issue as never))));
}

export async function getIssueById(req: Request, res: Response): Promise<void> {
  markDeprecated(res);
  const issue = await IssueModel.findById(req.params.id)
    .populate("author", "username avatarUrl")
    .lean();
  if (!issue) {
    throw ApiError.notFound("Issue not found!", "NOT_FOUND");
  }

  const repo = await RepositoryModel.findById((issue as { repo: unknown }).repo);
  if (!repo) {
    throw ApiError.notFound("Repository not found!", "NOT_FOUND");
  }

  assertRepoPermission(req.user, "repo:view", toPolicyRepo(repo));
  res.status(200).json(toLegacyIssueShape(toSafeIssueDto(issue as never)));
}
