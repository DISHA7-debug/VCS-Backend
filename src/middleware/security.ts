import cors from "cors";
import helmet from "helmet";
import type { RequestHandler } from "express";
import { ApiError } from "../utils/apiError";

export function parseAllowedOrigins(raw?: string): string[] {
  const source = raw || process.env.CORS_ORIGINS || "http://localhost:5173";
  return source
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0 && origin !== "*");
}

export function createHelmetMiddleware(nodeEnv = process.env.NODE_ENV): RequestHandler {
  const isProd = nodeEnv === "production";

  return helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
    hsts: isProd ? { maxAge: 31536000, includeSubDomains: true } : false,
    xContentTypeOptions: true,
    frameguard: { action: "deny" },
  });
}

export function createCorsMiddleware(allowedOriginsRaw?: string): RequestHandler {
  const allowedOrigins = new Set(parseAllowedOrigins(allowedOriginsRaw));

  return cors({
    origin: (origin, callback) => {
      // Allow non-browser requests without an Origin header (CLI, curl, Supertest)
      if (!origin) {
        callback(null, true);
        return;
      }
      if (allowedOrigins.has(origin)) {
        callback(null, true);
        return;
      }
      callback(ApiError.forbidden("Origin not allowed by CORS", "CORS_ORIGIN_DENIED"));
    },
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Request-Id", "X-Requested-With"],
    exposedHeaders: ["X-Request-Id"],
  });
}
