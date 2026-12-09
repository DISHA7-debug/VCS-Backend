import type { NextFunction, Request, RequestHandler, Response } from "express";
import {
  PersonalAccessTokenModel,
  type PatScope,
} from "../db/models/PersonalAccessToken";
import { UserModel } from "../db/models/User";
import { verifyAccessToken, hashOpaqueToken } from "../modules/auth/tokens";
import { PAT_FORMAT_REGEX } from "../modules/tokens/tokens.service";
import { ApiError } from "../utils/apiError";

export interface AuthenticatedUser {
  id: string;
  role: "user" | "admin";
  tokenVersion: number;
  authType: "jwt" | "pat";
  patId?: string;
  scopes?: PatScope[];
}

declare module "express-serve-static-core" {
  interface Request {
    user?: AuthenticatedUser;
  }
}

export function extractBearerToken(req: Request): string | null {
  const header = req.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1] ? match[1].trim() : null;
}

export async function resolveActiveSessionUser(
  token: string
): Promise<AuthenticatedUser | null> {
  const payload = verifyAccessToken(token);
  if (!payload) return null;

  const user = await UserModel.findById(payload.sub)
    .select("_id role tokenVersion")
    .lean<{ _id: unknown; role: "user" | "admin"; tokenVersion: number } | null>();

  if (!user || user.tokenVersion !== payload.ver) {
    return null;
  }

  return {
    id: String(user._id),
    role: user.role,
    tokenVersion: user.tokenVersion,
    authType: "jwt",
  };
}

export async function resolvePersonalAccessTokenUser(
  rawToken: string
): Promise<AuthenticatedUser | null> {
  if (!PAT_FORMAT_REGEX.test(rawToken)) {
    return null;
  }

  const tokenHash = hashOpaqueToken(rawToken);
  const pat = await PersonalAccessTokenModel.findOne({
    tokenHash,
    revokedAt: null,
  })
    .select("_id user scopes expiresAt")
    .lean<{
      _id: string;
      user: string;
      scopes: PatScope[];
      expiresAt?: Date | null;
    } | null>();

  if (!pat) {
    return null;
  }
  if (pat.expiresAt && pat.expiresAt.getTime() <= Date.now()) {
    return null;
  }

  const user = await UserModel.findById(pat.user)
    .select("_id role tokenVersion")
    .lean<{ _id: unknown; role: "user" | "admin"; tokenVersion: number } | null>();

  if (!user) {
    return null;
  }

  await PersonalAccessTokenModel.updateOne(
    { _id: String(pat._id) },
    { $set: { lastUsedAt: new Date() } }
  );

  return {
    id: String(user._id),
    role: user.role,
    tokenVersion: user.tokenVersion,
    authType: "pat",
    patId: String(pat._id),
    scopes: pat.scopes,
  };
}

export interface AuthenticateOptions {
  optional?: boolean;
}

export function authenticate(
  options: AuthenticateOptions = {}
): RequestHandler {
  const { optional = false } = options;

  return async (
    req: Request,
    _res: Response,
    next: NextFunction
  ): Promise<void> => {
    const authHeader = req.get("authorization");
    if (!authHeader) {
      if (optional) {
        req.user = undefined;
        next();
        return;
      }
      next(ApiError.unauthorized("Authentication required", "UNAUTHORIZED"));
      return;
    }

    const token = extractBearerToken(req);
    if (!token) {
      next(ApiError.unauthorized("Invalid authorization header", "UNAUTHORIZED"));
      return;
    }

    const resolved = token.startsWith("rsp_")
      ? await resolvePersonalAccessTokenUser(token)
      : await resolveActiveSessionUser(token);

    if (!resolved) {
      next(ApiError.unauthorized("Invalid or expired access token", "UNAUTHORIZED"));
      return;
    }

    req.user = resolved;
    next();
  };
}

export function hasPatScope(
  user: AuthenticatedUser | undefined,
  requiredScope: PatScope
): boolean {
  if (!user || user.authType !== "pat") {
    return true;
  }
  const scopes = user.scopes ?? [];
  if (requiredScope === "repo:read") {
    return scopes.includes("repo:read") || scopes.includes("repo:write");
  }
  return scopes.includes(requiredScope);
}

export function assertPatScope(
  user: AuthenticatedUser | undefined,
  requiredScope: PatScope
): void {
  if (user?.authType === "pat" && !hasPatScope(user, requiredScope)) {
    throw ApiError.forbidden(
      `Personal access token requires '${requiredScope}' scope`,
      "INSUFFICIENT_SCOPE"
    );
  }
}

export function requireScopes(...requiredScopes: PatScope[]): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(ApiError.unauthorized("Authentication required", "UNAUTHORIZED"));
      return;
    }
    try {
      for (const scope of requiredScopes) {
        assertPatScope(req.user, scope);
      }
      next();
    } catch (err) {
      next(err);
    }
  };
}

export function requireJwtOnly(): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(ApiError.unauthorized("Authentication required", "UNAUTHORIZED"));
      return;
    }
    if (req.user.authType !== "jwt") {
      next(
        ApiError.forbidden(
          "This endpoint requires a browser session JWT, not a Personal Access Token",
          "JWT_REQUIRED"
        )
      );
      return;
    }
    next();
  };
}
