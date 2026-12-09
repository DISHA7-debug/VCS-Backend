import type { NextFunction, Request, Response } from "express";
import type { IssueDocument } from "../../db/models/Issue";
import { ApiError } from "../../utils/apiError";
import { extractObjectId } from "../repos/repos.service";
import {
  createIssueForRepo,
  deleteIssueByDoc,
  findIssueDocByNumber,
  listRepoIssues,
  toSafeIssueDto,
  updateIssueByDoc,
} from "./issues.service";

declare module "express-serve-static-core" {
  interface Request {
    issueDoc?: IssueDocument;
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

export async function listIssuesController(
  req: Request,
  res: Response
): Promise<void> {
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

export async function createIssueController(
  req: Request,
  res: Response
): Promise<void> {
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

export async function getIssueController(
  req: Request,
  res: Response
): Promise<void> {
  res.status(200).json({ issue: toSafeIssueDto(req.issueDoc! as never) });
}

export async function updateIssueController(
  req: Request,
  res: Response
): Promise<void> {
  const updated = await updateIssueByDoc(req.issueDoc!, {
    title: req.body.title,
    body: req.body.body,
    state: req.body.state,
    labels: req.body.labels,
    assignees: req.body.assignees,
  });
  res.status(200).json({ issue: updated });
}

export async function deleteIssueController(
  req: Request,
  res: Response
): Promise<void> {
  await deleteIssueByDoc(req.issueDoc!);
  res.status(200).json({ ok: true });
}
