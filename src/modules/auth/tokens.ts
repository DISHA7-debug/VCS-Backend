import crypto from "node:crypto";
import jwt, { type SignOptions } from "jsonwebtoken";
import type { Response } from "express";

export const REFRESH_COOKIE_NAME = "rsp_refresh";
export const REFRESH_COOKIE_PATH = "/api/v1/auth";
export const SESSION_HINT_COOKIE_NAME = "rs_session";
export const SESSION_HINT_COOKIE_PATH = "/";
export const JWT_ISSUER = "reposphere-api";
export const JWT_AUDIENCE = "reposphere-web";

export interface AccessTokenPayload {
  sub: string;
  ver: number;
  role: "user" | "admin";
  jti: string;
  iss: string;
  aud: string;
  iat?: number;
  exp?: number;
}

function getAccessSecret(): string {
  const secret = process.env.JWT_ACCESS_SECRET || process.env.JWT_SECRET_KEY;
  if (!secret || secret.length < 32) {
    throw new Error("JWT_ACCESS_SECRET must be configured (min 32 characters)");
  }
  return secret;
}

function getRefreshPepper(): string {
  const pepper = process.env.REFRESH_TOKEN_PEPPER;
  if (!pepper || pepper.length < 32) {
    throw new Error("REFRESH_TOKEN_PEPPER must be configured (min 32 characters)");
  }
  return pepper;
}

export function getAccessTokenTtl(): string {
  return process.env.ACCESS_TOKEN_TTL || "15m";
}

export function getRefreshTokenTtlDays(): number {
  const parsed = Number(process.env.REFRESH_TOKEN_TTL_DAYS || 30);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 30;
}

export function signAccessToken(params: {
  userId: string;
  role: "user" | "admin";
  tokenVersion: number;
}): string {
  const options: SignOptions = {
    algorithm: "HS256",
    expiresIn: getAccessTokenTtl() as SignOptions["expiresIn"],
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
    jwtid: crypto.randomUUID(),
    subject: params.userId,
  };

  return jwt.sign(
    {
      ver: params.tokenVersion,
      role: params.role,
    },
    getAccessSecret(),
    options
  );
}

export function verifyAccessToken(token: string): AccessTokenPayload | null {
  try {
    const decoded = jwt.verify(token, getAccessSecret(), {
      algorithms: ["HS256"],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    });
    if (typeof decoded !== "object" || !decoded || !decoded.sub) {
      return null;
    }
    return decoded as AccessTokenPayload;
  } catch {
    return null;
  }
}

export function generateOpaqueToken(): string {
  return crypto.randomBytes(32).toString("hex");
}

export function hashOpaqueToken(rawToken: string): string {
  return crypto.createHmac("sha256", getRefreshPepper()).update(rawToken).digest("hex");
}

function shouldUseSecureCookie(): boolean {
  return (process.env.NODE_ENV || "development") !== "development";
}

export function setRefreshCookie(
  res: Response,
  rawToken: string,
  ttlDays = getRefreshTokenTtlDays()
): void {
  const domain = process.env.COOKIE_DOMAIN?.trim();
  const maxAge = ttlDays * 24 * 60 * 60 * 1000;
  const secure = shouldUseSecureCookie();

  // Keep the HttpOnly refresh token host-only to the API domain (e.g. api.<domain>).
  res.cookie(REFRESH_COOKIE_NAME, rawToken, {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: REFRESH_COOKIE_PATH,
    maxAge,
  });

  // Scope only the non-secret session-hint cookie to COOKIE_DOMAIN (e.g. .<domain>)
  // so app.<domain> can detect active sessions before attempting startup refresh.
  res.cookie(SESSION_HINT_COOKIE_NAME, "1", {
    httpOnly: false,
    secure,
    sameSite: "lax",
    path: SESSION_HINT_COOKIE_PATH,
    maxAge,
    ...(domain ? { domain } : {}),
  });
}

export function clearRefreshCookie(res: Response): void {
  const domain = process.env.COOKIE_DOMAIN?.trim();
  const secure = shouldUseSecureCookie();

  res.clearCookie(REFRESH_COOKIE_NAME, {
    httpOnly: true,
    secure,
    sameSite: "lax",
    path: REFRESH_COOKIE_PATH,
  });

  res.clearCookie(SESSION_HINT_COOKIE_NAME, {
    httpOnly: false,
    secure,
    sameSite: "lax",
    path: SESSION_HINT_COOKIE_PATH,
    ...(domain ? { domain } : {}),
  });
}
