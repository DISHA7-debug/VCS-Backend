import type { NextFunction, Request, RequestHandler, Response } from "express";
import { UserModel } from "../db/models/User";
import { verifyAccessToken } from "../modules/auth/tokens";
import { ApiError } from "../utils/apiError";

export interface AuthenticatedUser {
  id: string;
  role: "user" | "admin";
  tokenVersion: number;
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

    const resolved = await resolveActiveSessionUser(token);
    if (!resolved) {
      next(ApiError.unauthorized("Invalid or expired access token", "UNAUTHORIZED"));
      return;
    }

    req.user = resolved;
    next();
  };
}
