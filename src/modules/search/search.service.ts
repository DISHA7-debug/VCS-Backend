import type { Types } from "mongoose";
import { LIMITS } from "../../config/constants";
import { RepositoryModel, type RepositoryDocument } from "../../db/models/Repository";
import { UserModel, type UserDocument } from "../../db/models/User";
import {
  buildCursorFilter,
  clampPageLimit,
  decodeCursor,
  encodeCursor,
} from "../../utils/pagination";
import { escapeRegExp } from "../../utils/regex";
import { toSafeUserDto, type SafeUserDto } from "../auth/auth.service";
import { toSafeRepoDto, type SafeRepoDto } from "../repos/repos.service";

export interface SearchResultsDto {
  query: string;
  repos: { items: SafeRepoDto[]; nextCursor: string | null };
  users: { items: SafeUserDto[]; nextCursor: string | null };
}

async function searchRepos(params: {
  q: string;
  viewerId?: string;
  cursor?: string;
  limit: number;
}): Promise<{ items: SafeRepoDto[]; nextCursor: string | null }> {
  const escaped = escapeRegExp(params.q);

  const visibilityFilter: Record<string, unknown> = params.viewerId
    ? {
        $or: [
          { visibility: "public" },
          { owner: params.viewerId },
          { "collaborators.user": params.viewerId },
        ],
      }
    : { visibility: "public" };

  const textOrPrefixFilter: Record<string, unknown> = {
    $or: [
      { nameLower: { $regex: escaped, $options: "i" } },
      { description: { $regex: escaped, $options: "i" } },
      { topics: { $regex: escaped, $options: "i" } },
    ],
  };

  const conditions: Record<string, unknown>[] = [visibilityFilter, textOrPrefixFilter];
  const cursorFilter = buildCursorFilter(decodeCursor(params.cursor));
  if (cursorFilter) {
    conditions.push(cursorFilter);
  }

  const docs = await RepositoryModel.find({ $and: conditions })
    .sort({ createdAt: -1, _id: -1 })
    .limit(params.limit + 1)
    .populate("owner", "username avatarUrl")
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .lean<Array<RepositoryDocument & { _id: Types.ObjectId; createdAt?: Date }>>();

  const hasMore = docs.length > params.limit;
  const page = hasMore ? docs.slice(0, params.limit) : docs;
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last ? encodeCursor(last.createdAt ?? new Date(0), String(last._id)) : null;

  return {
    items: page.map((doc) => toSafeRepoDto(doc as never)),
    nextCursor,
  };
}

async function searchUsers(params: {
  q: string;
  cursor?: string;
  limit: number;
}): Promise<{ items: SafeUserDto[]; nextCursor: string | null }> {
  const escaped = escapeRegExp(params.q);

  const conditions: Record<string, unknown>[] = [
    {
      $or: [
        { username: { $regex: escaped, $options: "i" } },
        { bio: { $regex: escaped, $options: "i" } },
      ],
    },
  ];
  const cursorFilter = buildCursorFilter(decodeCursor(params.cursor));
  if (cursorFilter) {
    conditions.push(cursorFilter);
  }

  const docs = await UserModel.find({ $and: conditions })
    .sort({ createdAt: -1, _id: -1 })
    .limit(params.limit + 1)
    .select("username emailVerified role avatarUrl bio counts createdAt")
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .lean<Array<UserDocument & { _id: Types.ObjectId; createdAt?: Date }>>();

  const hasMore = docs.length > params.limit;
  const page = hasMore ? docs.slice(0, params.limit) : docs;
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last ? encodeCursor(last.createdAt ?? new Date(0), String(last._id)) : null;

  return {
    items: page.map((doc) => toSafeUserDto(doc)),
    nextCursor,
  };
}

export async function runSearch(params: {
  q: string;
  type: "all" | "repos" | "users";
  viewerId?: string;
  cursor?: string;
  limit?: number;
}): Promise<SearchResultsDto> {
  const limit = clampPageLimit(params.limit);
  const repoPromise =
    params.type === "all" || params.type === "repos"
      ? searchRepos({
          q: params.q,
          viewerId: params.viewerId,
          cursor: params.type === "repos" ? params.cursor : undefined,
          limit,
        })
      : Promise.resolve({ items: [], nextCursor: null });

  const userPromise =
    params.type === "all" || params.type === "users"
      ? searchUsers({
          q: params.q,
          cursor: params.type === "users" ? params.cursor : undefined,
          limit,
        })
      : Promise.resolve({ items: [], nextCursor: null });

  const [repos, users] = await Promise.all([repoPromise, userPromise]);
  return {
    query: params.q,
    repos,
    users,
  };
}
