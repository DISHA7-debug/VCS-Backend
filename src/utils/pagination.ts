import mongoose from "mongoose";
import { LIMITS } from "../config/constants";
import { ApiError } from "./apiError";

export interface CursorPayload {
  createdAt: Date;
  id: mongoose.Types.ObjectId;
}

export function clampPageLimit(rawLimit?: number): number {
  if (!rawLimit || !Number.isFinite(rawLimit)) {
    return LIMITS.PAGE_DEFAULT_LIMIT;
  }
  return Math.min(Math.max(1, Math.floor(rawLimit)), LIMITS.PAGE_MAX_LIMIT);
}

export function encodeCursor(createdAt: Date, id: string): string {
  const payload = JSON.stringify({
    c: createdAt.toISOString(),
    i: id,
  });
  return Buffer.from(payload, "utf8").toString("base64url");
}

export function decodeCursor(rawCursor?: string): CursorPayload | null {
  if (!rawCursor) return null;
  try {
    const decoded = JSON.parse(Buffer.from(rawCursor, "base64url").toString("utf8")) as {
      c?: unknown;
      i?: unknown;
    };

    if (typeof decoded.c !== "string" || typeof decoded.i !== "string") {
      throw new Error("Invalid cursor structure");
    }

    const createdAt = new Date(decoded.c);
    if (Number.isNaN(createdAt.getTime()) || !mongoose.isValidObjectId(decoded.i)) {
      throw new Error("Invalid cursor values");
    }

    return {
      createdAt,
      id: new mongoose.Types.ObjectId(decoded.i),
    };
  } catch {
    throw ApiError.badRequest("INVALID_CURSOR", "Invalid pagination cursor");
  }
}

export function buildCursorFilter(cursor: CursorPayload | null): Record<string, unknown> | null {
  if (!cursor) return null;
  return {
    $or: [
      { createdAt: { $lt: cursor.createdAt } },
      { createdAt: cursor.createdAt, _id: { $lt: cursor.id } },
    ],
  };
}
