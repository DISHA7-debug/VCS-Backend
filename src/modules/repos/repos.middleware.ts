import type { NextFunction, Request, Response } from "express";
import type { RepositoryDocument } from "../../db/models/Repository";
import { hasPatScope } from "../../middleware/authenticate";
import { can } from "../../policies/repoPolicy";
import { ApiError } from "../../utils/apiError";
import { findRepoDocByOwnerAndName, toPolicyRepo } from "./repos.service";

declare module "express-serve-static-core" {
  interface Request {
    repoDoc?: RepositoryDocument;
  }
}

export async function loadRepoByOwnerAndName(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  const { owner, name } = req.params as { owner: string; name: string };
  const doc = await findRepoDocByOwnerAndName(owner, name);

  if (!doc) {
    next(ApiError.notFound("Repository not found", "NOT_FOUND"));
    return;
  }

  const policyRepo = toPolicyRepo(doc);
  if (
    !can(req.user, "repo:view", policyRepo) ||
    (doc.visibility === "private" && !hasPatScope(req.user, "repo:read"))
  ) {
    next(ApiError.notFound("Repository not found", "NOT_FOUND"));
    return;
  }

  req.repo = policyRepo;
  req.repoDoc = doc;
  next();
}
