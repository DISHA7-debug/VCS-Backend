import type { Types } from "mongoose";
import { LIMITS } from "../../config/constants";
import { logger } from "../../config/logger";
import {
  NotificationModel,
  type NotificationDocument,
  type NotificationType,
} from "../../db/models/Notification";
import { emitNotificationToUser } from "../../realtime/socket";
import { ApiError } from "../../utils/apiError";
import {
  buildCursorFilter,
  clampPageLimit,
  decodeCursor,
  encodeCursor,
} from "../../utils/pagination";
import { extractObjectId } from "../repos/repos.service";

export interface SafeNotificationActorDto {
  id: string;
  username: string;
  avatarUrl?: string;
}

export interface SafeNotificationDto {
  id: string;
  type: NotificationType;
  title: string;
  link: string;
  actor: SafeNotificationActorDto | string | null;
  readAt: Date | null;
  createdAt?: Date;
}

type PopulatedActor = {
  _id: Types.ObjectId | string;
  username: string;
  avatarUrl?: string;
};

export function toSafeNotificationDto(
  doc: Omit<NotificationDocument, "actor"> & {
    _id: unknown;
    actor?: PopulatedActor | Types.ObjectId | string | null;
  }
): SafeNotificationDto {
  const actorField =
    doc.actor && typeof doc.actor === "object" && "username" in doc.actor
      ? {
          id: String(doc.actor._id),
          username: doc.actor.username,
          ...(doc.actor.avatarUrl ? { avatarUrl: doc.actor.avatarUrl } : {}),
        }
      : doc.actor
        ? extractObjectId(doc.actor)
        : null;

  return {
    id: String(doc._id),
    type: doc.type,
    title: doc.title,
    link: doc.link ?? "",
    actor: actorField,
    readAt: doc.readAt ?? null,
    createdAt: doc.createdAt,
  };
}

export async function createAndEmitNotification(params: {
  recipientId: string;
  actorId?: string | null;
  type: NotificationType;
  title: string;
  link?: string;
}): Promise<SafeNotificationDto | null> {
  if (!params.recipientId || (params.actorId && params.recipientId === params.actorId)) {
    return null;
  }

  try {
    const created = await NotificationModel.create({
      recipient: params.recipientId,
      actor: params.actorId ?? null,
      type: params.type,
      title: params.title,
      link: params.link ?? "",
    });

    const populated = await NotificationModel.findById(created._id)
      .populate("actor", "username avatarUrl")
      .lean();
    if (!populated) return null;

    const dto = toSafeNotificationDto(populated as never);
    emitNotificationToUser(params.recipientId, dto);
    return dto;
  } catch (err) {
    logger.warn(
      { err: err instanceof Error ? err.message : String(err), type: params.type },
      "Failed to persist or emit notification"
    );
    return null;
  }
}

export async function listUserNotifications(params: {
  userId: string;
  unreadOnly?: boolean;
  cursor?: string;
  limit?: number;
}): Promise<{ items: SafeNotificationDto[]; nextCursor: string | null; unreadCount: number }> {
  const limit = clampPageLimit(params.limit);
  const cursorFilter = buildCursorFilter(decodeCursor(params.cursor));
  const baseFilter: Record<string, unknown> = { recipient: params.userId };
  if (params.unreadOnly) {
    baseFilter.readAt = null;
  }
  const filter = cursorFilter ? { $and: [baseFilter, cursorFilter] } : baseFilter;

  const [docs, unreadDocs] = await Promise.all([
    NotificationModel.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
      .populate("actor", "username avatarUrl")
      .lean(),
    NotificationModel.find({ recipient: params.userId, readAt: null })
      .select("_id")
      .limit(100)
      .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
      .lean(),
  ]);

  const hasMore = docs.length > limit;
  const pageDocs = hasMore ? docs.slice(0, limit) : docs;
  const last = pageDocs[pageDocs.length - 1] as { createdAt?: Date; _id: unknown } | undefined;

  return {
    items: pageDocs.map((doc) => toSafeNotificationDto(doc as never)),
    nextCursor:
      hasMore && last?.createdAt ? encodeCursor(new Date(last.createdAt), String(last._id)) : null,
    unreadCount: unreadDocs.length,
  };
}

export async function markNotificationRead(params: {
  userId: string;
  notificationId: string;
}): Promise<SafeNotificationDto> {
  const updated = await NotificationModel.findOneAndUpdate(
    { _id: params.notificationId, recipient: params.userId },
    { $set: { readAt: new Date() } },
    { returnDocument: "after" }
  )
    .populate("actor", "username avatarUrl")
    .lean();

  if (!updated) {
    throw ApiError.notFound("Notification not found", "NOT_FOUND");
  }

  return toSafeNotificationDto(updated as never);
}

export async function markAllNotificationsRead(userId: string): Promise<{ updatedCount: number }> {
  const res = await NotificationModel.updateMany(
    { recipient: userId, readAt: null },
    { $set: { readAt: new Date() } }
  );
  return { updatedCount: res.modifiedCount ?? 0 };
}
