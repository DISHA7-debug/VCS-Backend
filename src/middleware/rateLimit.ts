import rateLimit from "express-rate-limit";
import { RedisStore, type RedisReply } from "rate-limit-redis";
import type { Request, RequestHandler, Response } from "express";
import { LIMITS } from "../config/constants";
import { ensureRedisReady, getRedisClient } from "../services/cache/redis";

export interface RateLimitTierOptions {
  tierName: string;
  windowMs: number;
  max: number;
  enabled?: boolean;
  skipSuccessfulRequests?: boolean;
  message?: string;
}

function buildOptionalRedisStore(tierName: string) {
  const client = getRedisClient();
  if (!client) {
    return undefined;
  }

  return new RedisStore({
    prefix: `rs:rl:${tierName}:`,
    sendCommand: async (command: string, ...args: string[]) => {
      const ready = await ensureRedisReady();
      if (!ready) {
        throw new Error("Redis rate-limit store unavailable");
      }
      return (await client.call(command, ...args)) as RedisReply;
    },
  });
}

function createTieredLimiter({
  tierName,
  windowMs,
  max,
  enabled = process.env.NODE_ENV !== "test",
  skipSuccessfulRequests = false,
  message = "Too many requests, please try again later",
}: RateLimitTierOptions): RequestHandler {
  if (!enabled) {
    return (_req, _res, next) => next();
  }

  return rateLimit({
    windowMs,
    limit: max,
    skipSuccessfulRequests,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    passOnStoreError: true,
    store: buildOptionalRedisStore(tierName),
    handler: (req: Request, res: Response) => {
      res.status(429).json({
        error: {
          code: "RATE_LIMITED",
          message,
          requestId: req.requestId || "unknown",
        },
      });
    },
  });
}

function createAccountLoginLimiter(enabled = process.env.NODE_ENV !== "test"): RequestHandler {
  if (!enabled) {
    return (_req, _res, next) => next();
  }

  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    passOnStoreError: true,
    store: buildOptionalRedisStore("account_login"),
    validate: { keyGeneratorIpFallback: false },
    keyGenerator: (req: Request) => {
      const rawEmail = typeof req.body?.email === "string" ? req.body.email : "";
      const normalized = rawEmail.trim().toLowerCase();
      return normalized || "anonymous";
    },
    handler: (req: Request, res: Response) => {
      res.status(429).json({
        error: {
          code: "RATE_LIMITED",
          message: "Too many login attempts for this account, please try again later",
          requestId: req.requestId || "unknown",
        },
      });
    },
  });
}

function createPushInitLimiter(enabled = process.env.NODE_ENV !== "test"): RequestHandler {
  if (!enabled) {
    return (_req, _res, next) => next();
  }

  return rateLimit({
    windowMs: LIMITS.PUSH_INIT_RATE_LIMIT_WINDOW_MS,
    limit: LIMITS.PUSH_INIT_RATE_LIMIT_MAX,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    passOnStoreError: true,
    store: buildOptionalRedisStore("push_init"),
    validate: { keyGeneratorIpFallback: false },
    keyGenerator: (req: Request) => req.user?.id || req.ip || "anonymous",
    handler: (req: Request, res: Response) => {
      res.status(429).json({
        error: {
          code: "RATE_LIMITED",
          message: "Too many push initializations, please try again later",
          requestId: req.requestId || "unknown",
        },
      });
    },
  });
}

export function createRateLimiters(enabled = process.env.NODE_ENV !== "test") {
  return {
    strict: createTieredLimiter({
      tierName: "strict",
      windowMs: 15 * 60 * 1000,
      max: 10,
      enabled,
    }),
    pushInit: createPushInitLimiter(enabled),
    accountLogin: createAccountLoginLimiter(enabled),
    refresh: createTieredLimiter({
      tierName: "refresh",
      windowMs: 15 * 60 * 1000,
      max: 300,
      enabled,
    }),
    refreshFailures: createTieredLimiter({
      tierName: "refresh_failures",
      windowMs: 15 * 60 * 1000,
      max: 15,
      skipSuccessfulRequests: true,
      enabled,
      message: "Too many failed refresh attempts, please sign in again",
    }),
    medium: createTieredLimiter({
      tierName: "medium",
      windowMs: 15 * 60 * 1000,
      max: 30,
      enabled,
    }),
    standard: createTieredLimiter({
      tierName: "standard",
      windowMs: 60 * 1000,
      max: 120,
      enabled,
    }),
  };
}

export type RateLimiters = ReturnType<typeof createRateLimiters>;

export const rateLimiters = createRateLimiters();
export { createTieredLimiter };
