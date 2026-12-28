import type { NextFunction, Request, Response } from "express";
import type { PullRequestDocument, PullRequestState } from "../../db/models/PullRequest";
import { ApiError } from "../../utils/apiError";
import { extractObjectId } from "../repos/repos.service";
import {
  createPullRequestForRepo,
  findPullRequestDocByNumber,
  getPullRequestDetail,
  listRepoPullRequests,
  mergePullRequestFastForward,
  updatePullRequestByDoc,
} from "./pulls.service";

declare module "express-serve-static-core" {
  interface Request {
    pullRequestDoc?: PullRequestDocument;
  }
}

export async function loadPullRequestByNumber(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const { number } = res.locals.validated!.params as { number: number };
  const doc = await findPullRequestDocByNumber(String(req.repoDoc!._id), number);
  if (!doc) {
    next(ApiError.notFound("Pull request not found", "NOT_FOUND"));
    return;
  }
  req.issue = { author: extractObjectId(doc.author) };
  req.pullRequestDoc = doc;
  next();
}

export async function listPullsController(req: Request, res: Response): Promise<void> {
  const query = (res.locals.validated?.query ?? {}) as {
    state?: PullRequestState;
    cursor?: string;
    limit?: number;
  };
  const result = await listRepoPullRequests({
    repoId: String(req.repoDoc!._id),
    ...query,
  });
  res.status(200).json(result);
}

export async function createPullController(req: Request, res: Response): Promise<void> {
  const pr = await createPullRequestForRepo({
    repoId: String(req.repoDoc!._id),
    authorId: req.user!.id,
    title: req.body.title,
    body: req.body.body,
    sourceBranch: req.body.sourceBranch,
    targetBranch: req.body.targetBranch,
    meta: { ip: req.ip || "", userAgent: req.get("user-agent") || "" },
  });
  res.status(201).json({ pullRequest: pr });
}

export async function getPullController(req: Request, res: Response): Promise<void> {
  const detail = await getPullRequestDetail(req.pullRequestDoc!);
  res.status(200).json(detail);
}

export async function updatePullController(req: Request, res: Response): Promise<void> {
  const updated = await updatePullRequestByDoc(req.pullRequestDoc!, {
    title: req.body.title,
    body: req.body.body,
    state: req.body.state,
  });
  res.status(200).json({ pullRequest: updated });
}

export async function mergePullController(req: Request, res: Response): Promise<void> {
  const merged = await mergePullRequestFastForward({
    pr: req.pullRequestDoc!,
    actorId: req.user!.id,
    meta: { ip: req.ip || "", userAgent: req.get("user-agent") || "" },
  });
  res.status(200).json({ pullRequest: merged });
}
