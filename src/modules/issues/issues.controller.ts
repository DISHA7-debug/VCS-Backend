import type { NextFunction, Request, Response } from "express";
import type { IssueDocument } from "../../db/models/Issue";
import type { IssueCommentDocument } from "../../db/models/IssueComment";
import { ApiError } from "../../utils/apiError";
import { extractObjectId } from "../repos/repos.service";
import {
  createIssueComment,
  createIssueForRepo,
  deleteIssueByDoc,
  deleteIssueCommentByDoc,
  findIssueCommentDoc,
  findIssueDocByNumber,
  listIssueComments,
  listRepoIssues,
  toSafeIssueDto,
  updateIssueByDoc,
} from "./issues.service";

declare module "express-serve-static-core" {
  interface Request {
    issueDoc?: IssueDocument;
    issueCommentDoc?: IssueCommentDocument;
  }
}

export async function loadIssueByNumber(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const { number } = res.locals.validated!.params as { number: number };
  const doc = await findIssueDocByNumber(String(req.repoDoc!._id), number);
  if (!doc) {
    next(ApiError.notFound("Issue not found", "NOT_FOUND"));
    return;
  }
  req.issue = { author: extractObjectId(doc.author) };
  req.issueDoc = doc;
  next();
}

export async function listIssuesController(req: Request, res: Response): Promise<void> {
  const query = (res.locals.validated?.query ?? {}) as {
    state?: "open" | "closed";
    cursor?: string;
    limit?: number;
  };
  const result = await listRepoIssues({
    repoId: String(req.repoDoc!._id),
    ...query,
  });
  res.status(200).json(result);
}

export async function createIssueController(req: Request, res: Response): Promise<void> {
  const issue = await createIssueForRepo({
    repoId: String(req.repoDoc!._id),
    authorId: req.user!.id,
    title: req.body.title,
    body: req.body.body,
    labels: req.body.labels,
    assignees: req.body.assignees,
  });
  res.status(201).json({ issue });
}

export async function getIssueController(req: Request, res: Response): Promise<void> {
  res.status(200).json({ issue: toSafeIssueDto(req.issueDoc! as never) });
}

export async function updateIssueController(req: Request, res: Response): Promise<void> {
  const updated = await updateIssueByDoc(req.issueDoc!, {
    title: req.body.title,
    body: req.body.body,
    state: req.body.state,
    labels: req.body.labels,
    assignees: req.body.assignees,
  });
  res.status(200).json({ issue: updated });
}

export async function deleteIssueController(req: Request, res: Response): Promise<void> {
  await deleteIssueByDoc(req.issueDoc!);
  res.status(200).json({ ok: true });
}

export async function loadIssueCommentById(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const { commentId } = res.locals.validated!.params as { commentId: string };
  const doc = await findIssueCommentDoc(String(req.issueDoc!._id), commentId);
  if (!doc) {
    next(ApiError.notFound("Comment not found", "NOT_FOUND"));
    return;
  }
  req.issue = { author: extractObjectId(doc.author) };
  req.issueCommentDoc = doc;
  next();
}

export async function listIssueCommentsController(req: Request, res: Response): Promise<void> {
  const query = (res.locals.validated?.query ?? {}) as { cursor?: string; limit?: number };
  const result = await listIssueComments({
    issueId: String(req.issueDoc!._id),
    ...query,
  });
  res.status(200).json(result);
}

export async function createIssueCommentController(req: Request, res: Response): Promise<void> {
  const comment = await createIssueComment({
    repoId: String(req.repoDoc!._id),
    issueId: String(req.issueDoc!._id),
    authorId: req.user!.id,
    body: req.body.body,
    notifyRecipients: [extractObjectId(req.issueDoc!.author), extractObjectId(req.repoDoc!.owner)],
    issueNumber: req.issueDoc!.number,
    issueTitle: req.issueDoc!.title,
  });
  res.status(201).json({ comment });
}

export async function deleteIssueCommentController(req: Request, res: Response): Promise<void> {
  await deleteIssueCommentByDoc(req.issueCommentDoc!);
  res.status(200).json({ ok: true });
}
