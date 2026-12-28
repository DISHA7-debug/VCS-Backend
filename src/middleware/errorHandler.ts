import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { logger } from "../config/logger";
import { captureApiException } from "../observability/sentry";
import { ApiError, type ErrorDetail } from "../utils/apiError";

interface ErrorWithMeta extends Error {
  statusCode?: number;
  status?: number;
  type?: string;
  code?: number | string;
}

export function notFoundHandler(req: Request, _res: Response, next: NextFunction): void {
  next(ApiError.notFound(`Route ${req.method} ${req.path} not found`, "ROUTE_NOT_FOUND"));
}

export function errorHandler(
  err: ErrorWithMeta,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  const requestId = req.requestId || "unknown";

  if (err instanceof ApiError) {
    res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
        requestId,
      },
    });
    return;
  }

  if (err instanceof ZodError) {
    const details: ErrorDetail[] = err.issues.map((issue) => ({
      field: issue.path.join(".") || "body",
      message: issue.message,
    }));
    res.status(400).json({
      error: {
        code: "VALIDATION_ERROR",
        message: "Request validation failed",
        details,
        requestId,
      },
    });
    return;
  }

  if (err.type === "entity.parse.failed") {
    res.status(400).json({
      error: {
        code: "INVALID_JSON",
        message: "Malformed JSON request body",
        requestId,
      },
    });
    return;
  }

  if (err.type === "entity.too.large") {
    res.status(413).json({
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message: "Request body exceeds size limit",
        requestId,
      },
    });
    return;
  }

  if (err.name === "CastError") {
    res.status(400).json({
      error: {
        code: "INVALID_ID",
        message: "Invalid resource identifier",
        requestId,
      },
    });
    return;
  }

  if (err.code === 11000) {
    res.status(409).json({
      error: {
        code: "DUPLICATE_RESOURCE",
        message: "Resource already exists",
        requestId,
      },
    });
    return;
  }

  captureApiException(err, {
    requestId,
    method: req.method,
    path: req.path,
  });

  logger.error(
    {
      requestId,
      method: req.method,
      path: req.path,
      err: {
        name: err.name,
        message: err.message,
      },
    },
    "Unhandled request error"
  );

  res.status(500).json({
    error: {
      code: "INTERNAL_ERROR",
      message: "Internal server error",
      requestId,
    },
  });
}
