import type { NextFunction, Request, RequestHandler, Response } from "express";
import type { PatScope } from "../db/models/PersonalAccessToken";
import {
  can,
  type PolicyIssue,
  type PolicyRepo,
  type RepoAction,
} from "../policies/repoPolicy";
import { ApiError } from "../utils/apiError";
import { assertPatScope, type AuthenticatedUser } from "./authenticate";

declare module "express-serve-static-core" {
  interface Request {
    repo?: PolicyRepo;
    issue?: PolicyIssue;
  }
}

function requiredScopeForRepoAction(action: RepoAction): PatScope {
  return action === "repo:view" ? "repo:read" : "repo:write";
}

export function assertRepoPermission(
  user: AuthenticatedUser | null | undefined,
  action: RepoAction,
  repo: PolicyRepo,
  issue?: PolicyIssue | null
): void {
  if (!can(user, "repo:view", repo)) {
    throw ApiError.notFound("Repository not found", "NOT_FOUND");
  }
  if (!user) {
    if (!can(null, action, repo, issue)) {
      throw ApiError.unauthorized("Authentication required", "UNAUTHORIZED");
    }
    return;
  }

  assertPatScope(user, requiredScopeForRepoAction(action));

  if (!can(user, action, repo, issue)) {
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
