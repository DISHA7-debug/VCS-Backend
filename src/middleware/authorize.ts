import type { NextFunction, Request, RequestHandler, Response } from "express";
import {
  can,
  type PolicyIssue,
  type PolicyRepo,
  type PolicyUser,
  type RepoAction,
} from "../policies/repoPolicy";
import { ApiError } from "../utils/apiError";

declare module "express-serve-static-core" {
  interface Request {
    repo?: PolicyRepo;
    issue?: PolicyIssue;
  }
}

export function assertRepoPermission(
  user: PolicyUser | null | undefined,
  action: RepoAction,
  repo: PolicyRepo,
  issue?: PolicyIssue | null
): void {
  if (!can(user, "repo:view", repo)) {
    throw ApiError.notFound("Repository not found", "NOT_FOUND");
  }
  if (!can(user, action, repo, issue)) {
    if (!user) {
      throw ApiError.unauthorized("Authentication required", "UNAUTHORIZED");
    }
    throw ApiError.forbidden(
      "You do not have permission to perform this action",
      "FORBIDDEN"
    );
  }
}

export function authorize(action: RepoAction): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.repo) {
      next(ApiError.internal("Repository context not loaded"));
      return;
    }

    try {
      assertRepoPermission(req.user, action, req.repo, req.issue);
      next();
    } catch (err) {
      next(err);
    }
  };
}
