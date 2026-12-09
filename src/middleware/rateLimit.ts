import rateLimit from "express-rate-limit";
import type { Request, RequestHandler, Response } from "express";

export interface RateLimitTierOptions {
  windowMs: number;
  max: number;
  enabled?: boolean;
}

function createTieredLimiter({
  windowMs,
  max,
  enabled = process.env.NODE_ENV !== "test",
}: RateLimitTierOptions): RequestHandler {
  if (!enabled) {
    return (_req, _res, next) => next();
  }

  return rateLimit({
    windowMs,
    limit: max,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    handler: (req: Request, res: Response) => {
      res.status(429).json({
        error: {
          code: "RATE_LIMITED",
          message: "Too many requests, please try again later",
          requestId: req.requestId || "unknown",
        },
      });
    },
  });
}

export function createRateLimiters(enabled = process.env.NODE_ENV !== "test") {
  return {
    strict: createTieredLimiter({ windowMs: 15 * 60 * 1000, max: 10, enabled }),
    medium: createTieredLimiter({ windowMs: 15 * 60 * 1000, max: 30, enabled }),
    standard: createTieredLimiter({ windowMs: 60 * 1000, max: 120, enabled }),
  };
}

export const rateLimiters = createRateLimiters();
export { createTieredLimiter };
