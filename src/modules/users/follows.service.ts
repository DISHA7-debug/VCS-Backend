import type { Types } from "mongoose";
import { LIMITS } from "../../config/constants";
import { FollowModel } from "../../db/models/Follow";
import { UserModel, type UserDocument } from "../../db/models/User";
import { ApiError } from "../../utils/apiError";
import { isMongoDuplicateKey } from "../../utils/mongo";
import {
  buildCursorFilter,
  clampPageLimit,
  decodeCursor,
  encodeCursor,
} from "../../utils/pagination";
import { recordAuditLog } from "../audit/audit.service";
import { toSafeUserDto, type SafeUserDto, type SessionMeta } from "../auth/auth.service";
import { createAndEmitNotification } from "../notifications/notifications.service";

async function findTargetUser(username: string): Promise<UserDocument> {
  const target = await UserModel.findOne({ username: username.trim().toLowerCase() }).maxTimeMS(
    LIMITS.QUERY_MAX_TIME_MS
  );
  if (!target) {
    throw ApiError.notFound("User not found", "NOT_FOUND");
  }
  return target;
}

export async function getUserFollowState(params: {
  targetUsername: string;
  viewerId?: string;
}): Promise<{ following: boolean; followersCount: number; followingCount: number }> {
  const target = await findTargetUser(params.targetUsername);
  const existing =
    params.viewerId && params.viewerId !== String(target._id)
      ? await FollowModel.exists({ follower: params.viewerId, followee: target._id }).maxTimeMS(
          LIMITS.QUERY_MAX_TIME_MS
        )
      : null;

  return {
    following: Boolean(existing),
    followersCount: target.counts?.followers ?? 0,
    followingCount: target.counts?.following ?? 0,
  };
}

export async function followUser(params: {
  targetUsername: string;
  actorId: string;
  meta?: SessionMeta;
}): Promise<{ following: true; followersCount: number }> {
  const target = await findTargetUser(params.targetUsername);
  if (String(target._id) === params.actorId) {
    throw ApiError.badRequest("CANNOT_FOLLOW_SELF", "You cannot follow your own account");
  }

  let created = false;
  try {
    const res = await FollowModel.updateOne(
      { follower: params.actorId, followee: target._id },
      { $setOnInsert: { follower: params.actorId, followee: target._id } },
      { upsert: true }
    );
    created = res.upsertedCount === 1;
  } catch (err) {
    if (!isMongoDuplicateKey(err)) {
      throw err;
    }
  }

  let followersCount = target.counts?.followers ?? 0;
  if (created) {
    const [updatedFollowee] = await Promise.all([
      UserModel.findByIdAndUpdate(
        target._id,
        { $inc: { "counts.followers": 1 } },
        { returnDocument: "after", select: "counts" }
      ).lean<{ counts?: { followers?: number } } | null>(),
      UserModel.updateOne({ _id: params.actorId }, { $inc: { "counts.following": 1 } }),
    ]);
    followersCount = updatedFollowee?.counts?.followers ?? followersCount + 1;

    await recordAuditLog({
      actor: params.actorId,
      action: "user.followed",
      target: String(target._id),
      ip: params.meta?.ip,
      userAgent: params.meta?.userAgent,
    });

    await createAndEmitNotification({
      recipientId: String(target._id),
      actorId: params.actorId,
      type: "user.followed",
      title: "Started following you",
      link: "",
    });
  }

  return { following: true, followersCount };
}

export async function unfollowUser(params: {
  targetUsername: string;
  actorId: string;
  meta?: SessionMeta;
}): Promise<{ following: false; followersCount: number }> {
  const target = await findTargetUser(params.targetUsername);
  if (String(target._id) === params.actorId) {
    throw ApiError.badRequest("CANNOT_FOLLOW_SELF", "You cannot unfollow your own account");
  }

  const deleted = await FollowModel.deleteOne({
    follower: params.actorId,
    followee: target._id,
  });

  let followersCount = target.counts?.followers ?? 0;
  if (deleted.deletedCount === 1) {
    const [updatedFollowee] = await Promise.all([
      UserModel.findOneAndUpdate(
        { _id: target._id, "counts.followers": { $gt: 0 } },
        { $inc: { "counts.followers": -1 } },
        { returnDocument: "after", select: "counts" }
      ).lean<{ counts?: { followers?: number } } | null>(),
      UserModel.updateOne(
        { _id: params.actorId, "counts.following": { $gt: 0 } },
        { $inc: { "counts.following": -1 } }
      ),
    ]);
    followersCount = updatedFollowee?.counts?.followers ?? Math.max(0, followersCount - 1);

    await recordAuditLog({
      actor: params.actorId,
      action: "user.unfollowed",
      target: String(target._id),
      ip: params.meta?.ip,
      userAgent: params.meta?.userAgent,
    });
  }

  return { following: false, followersCount };
}

export async function listUserFollowers(params: {
  targetUsername: string;
  cursor?: string;
  limit?: number;
}): Promise<{ items: SafeUserDto[]; nextCursor: string | null }> {
  const target = await findTargetUser(params.targetUsername);
  const limit = clampPageLimit(params.limit);
  const cursorFilter = buildCursorFilter(decodeCursor(params.cursor));
  const filter: Record<string, unknown> = cursorFilter
    ? { $and: [{ followee: target._id }, cursorFilter] }
    : { followee: target._id };

  const rows = await FollowModel.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .populate("follower", "username emailVerified role avatarUrl bio counts createdAt")
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .lean<Array<{ _id: Types.ObjectId; createdAt?: Date; follower: UserDocument | null }>>();

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const lastRow = page[page.length - 1];
  const nextCursor =
    hasMore && lastRow ? encodeCursor(lastRow.createdAt ?? new Date(0), String(lastRow._id)) : null;

  return {
    items: page
      .filter((r): r is { _id: Types.ObjectId; createdAt?: Date; follower: UserDocument } =>
        Boolean(r.follower?._id)
      )
      .map((r) => toSafeUserDto(r.follower)),
    nextCursor,
  };
}

export async function listUserFollowing(params: {
  targetUsername: string;
  cursor?: string;
  limit?: number;
}): Promise<{ items: SafeUserDto[]; nextCursor: string | null }> {
  const target = await findTargetUser(params.targetUsername);
  const limit = clampPageLimit(params.limit);
  const cursorFilter = buildCursorFilter(decodeCursor(params.cursor));
  const filter: Record<string, unknown> = cursorFilter
    ? { $and: [{ follower: target._id }, cursorFilter] }
    : { follower: target._id };

  const rows = await FollowModel.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .populate("followee", "username emailVerified role avatarUrl bio counts createdAt")
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .lean<Array<{ _id: Types.ObjectId; createdAt?: Date; followee: UserDocument | null }>>();

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const lastRow = page[page.length - 1];
  const nextCursor =
    hasMore && lastRow ? encodeCursor(lastRow.createdAt ?? new Date(0), String(lastRow._id)) : null;

  return {
    items: page
      .filter((r): r is { _id: Types.ObjectId; createdAt?: Date; followee: UserDocument } =>
        Boolean(r.followee?._id)
      )
      .map((r) => toSafeUserDto(r.followee)),
    nextCursor,
  };
}
