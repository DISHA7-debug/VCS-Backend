import type { Types } from "mongoose";
import { LIMITS } from "../../config/constants";
import { RepositoryModel, type RepositoryDocument } from "../../db/models/Repository";
import { StarModel } from "../../db/models/Star";
import type { UserDocument } from "../../db/models/User";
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
import { extractObjectId } from "./repos.service";

export async function getRepoStarState(params: {
  repo: RepositoryDocument;
  viewerId?: string;
}): Promise<{ starred: boolean; starCount: number }> {
  const existing = params.viewerId
    ? await StarModel.exists({ user: params.viewerId, repo: params.repo._id }).maxTimeMS(
        LIMITS.QUERY_MAX_TIME_MS
      )
    : null;
  const freshRepo = await RepositoryModel.findById(params.repo._id)
    .select("starCount")
    .lean<{ starCount?: number } | null>();

  return {
    starred: Boolean(existing),
    starCount: freshRepo?.starCount ?? params.repo.starCount ?? 0,
  };
}

export async function starRepository(params: {
  repo: RepositoryDocument;
  actorId: string;
  meta?: SessionMeta;
}): Promise<{ starred: true; starCount: number }> {
  let created = false;
  try {
    const res = await StarModel.updateOne(
      { user: params.actorId, repo: params.repo._id },
      { $setOnInsert: { user: params.actorId, repo: params.repo._id } },
      { upsert: true }
    );
    created = res.upsertedCount === 1;
  } catch (err) {
    if (!isMongoDuplicateKey(err)) {
      throw err;
    }
  }

  let updatedRepo: { starCount?: number } | null;
  if (created) {
    updatedRepo = await RepositoryModel.findByIdAndUpdate(
      params.repo._id,
      { $inc: { starCount: 1 } },
      { returnDocument: "after", select: "starCount" }
    ).lean<{ starCount?: number } | null>();

    await recordAuditLog({
      actor: params.actorId,
      action: "repo.starred",
      target: String(params.repo._id),
      ip: params.meta?.ip,
      userAgent: params.meta?.userAgent,
    });

    await createAndEmitNotification({
      recipientId: extractObjectId(params.repo.owner),
      actorId: params.actorId,
      type: "repo.starred",
      title: `Starred repository ${params.repo.name}`,
      link: `/${params.repo.name}`,
    });
  } else {
    updatedRepo = await RepositoryModel.findById(params.repo._id)
      .select("starCount")
      .lean<{ starCount?: number } | null>();
  }

  return {
    starred: true,
    starCount: updatedRepo?.starCount ?? params.repo.starCount ?? 0,
  };
}

export async function unstarRepository(params: {
  repo: RepositoryDocument;
  actorId: string;
  meta?: SessionMeta;
}): Promise<{ starred: false; starCount: number }> {
  const deleted = await StarModel.deleteOne({
    user: params.actorId,
    repo: params.repo._id,
  });

  let updatedRepo: { starCount?: number } | null = null;
  if (deleted.deletedCount === 1) {
    updatedRepo = await RepositoryModel.findOneAndUpdate(
      { _id: params.repo._id, starCount: { $gt: 0 } },
      { $inc: { starCount: -1 } },
      { returnDocument: "after", select: "starCount" }
    ).lean<{ starCount?: number } | null>();

    await recordAuditLog({
      actor: params.actorId,
      action: "repo.unstarred",
      target: String(params.repo._id),
      ip: params.meta?.ip,
      userAgent: params.meta?.userAgent,
    });
  }

  if (!updatedRepo) {
    updatedRepo = await RepositoryModel.findById(params.repo._id)
      .select("starCount")
      .lean<{ starCount?: number } | null>();
  }

  return {
    starred: false,
    starCount: updatedRepo?.starCount ?? 0,
  };
}

export async function listRepoStargazers(params: {
  repo: RepositoryDocument;
  cursor?: string;
  limit?: number;
}): Promise<{ items: SafeUserDto[]; nextCursor: string | null }> {
  const limit = clampPageLimit(params.limit);
  const cursorFilter = buildCursorFilter(decodeCursor(params.cursor));
  const filter: Record<string, unknown> = cursorFilter
    ? { $and: [{ repo: params.repo._id }, cursorFilter] }
    : { repo: params.repo._id };

  const rows = await StarModel.find(filter)
    .sort({ createdAt: -1, _id: -1 })
    .limit(limit + 1)
    .populate("user", "username emailVerified role avatarUrl bio counts createdAt")
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .lean<Array<{ _id: Types.ObjectId; createdAt?: Date; user: UserDocument | null }>>();

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const lastRow = page[page.length - 1];
  const nextCursor =
    hasMore && lastRow ? encodeCursor(lastRow.createdAt ?? new Date(0), String(lastRow._id)) : null;

  const items = page
    .filter((row): row is { _id: Types.ObjectId; createdAt?: Date; user: UserDocument } =>
      Boolean(row.user?._id)
    )
    .map((row) => toSafeUserDto(row.user));

  return { items, nextCursor };
}
