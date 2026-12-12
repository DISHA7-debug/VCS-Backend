import { CoreValidationError, validateUsername } from "@reposphere/core";
import { LIMITS } from "../../config/constants";
import { getUserQuotaBytes } from "../../config/env";
import { UserModel, type UserDocument } from "../../db/models/User";
import { hasPatScope, type AuthenticatedUser } from "../../middleware/authenticate";
import { ApiError } from "../../utils/apiError";
import { isMongoDuplicateKey } from "../../utils/mongo";
import { toSafeUserDto, type SafeUserDto } from "../auth/auth.service";
import { listRepositories, type SafeRepoDto } from "../repos/repos.service";

export interface SelfUserDto extends SafeUserDto {
  email: string;
  storageQuotaBytes: number;
}

export function toSelfUserDto(user: UserDocument): SelfUserDto {
  return {
    ...toSafeUserDto(user),
    email: user.email,
    storageQuotaBytes: getUserQuotaBytes(),
  };
}

export async function getSelfProfile(userId: string): Promise<SelfUserDto> {
  const user = await UserModel.findById(userId).maxTimeMS(LIMITS.QUERY_MAX_TIME_MS);
  if (!user) {
    throw ApiError.notFound("User not found", "NOT_FOUND");
  }
  return toSelfUserDto(user);
}

export async function updateSelfProfile(
  userId: string,
  updates: { username?: string; bio?: string; avatarUrl?: string }
): Promise<SelfUserDto> {
  const setFields: Record<string, unknown> = {};
  if (updates.username !== undefined) {
    let normalizedUsername: string;
    try {
      normalizedUsername = validateUsername(updates.username);
    } catch (err) {
      if (err instanceof CoreValidationError) {
        throw ApiError.badRequest(err.code, err.message);
      }
      throw err;
    }

    const existing = await UserModel.findOne({
      username: normalizedUsername,
      _id: { $ne: userId },
    })
      .select("_id")
      .lean();
    if (existing) {
      throw ApiError.conflict("That username is already taken", "USERNAME_TAKEN");
    }
    setFields.username = normalizedUsername;
  }
  if (updates.bio !== undefined) setFields.bio = updates.bio;
  if (updates.avatarUrl !== undefined) setFields.avatarUrl = updates.avatarUrl;

  let user: UserDocument | null;
  try {
    user = await UserModel.findByIdAndUpdate(
      userId,
      { $set: setFields },
      { returnDocument: "after", runValidators: true }
    );
  } catch (err) {
    if (isMongoDuplicateKey(err)) {
      throw ApiError.conflict("That username is already taken", "USERNAME_TAKEN");
    }
    throw err;
  }

  if (!user) {
    throw ApiError.notFound("User not found", "NOT_FOUND");
  }
  return toSelfUserDto(user);
}

export async function getPublicUserByUsername(username: string): Promise<SafeUserDto> {
  const user = await UserModel.findOne({
    username: username.trim().toLowerCase(),
  }).maxTimeMS(LIMITS.QUERY_MAX_TIME_MS);

  if (!user) {
    throw ApiError.notFound("User not found", "NOT_FOUND");
  }
  return toSafeUserDto(user);
}

export async function listUserVisibleRepos(params: {
  username: string;
  viewer: AuthenticatedUser | null | undefined;
  cursor?: string;
  limit?: number;
}): Promise<{ items: SafeRepoDto[]; nextCursor: string | null }> {
  const targetUser = await UserModel.findOne({
    username: params.username.trim().toLowerCase(),
  })
    .select("_id")
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .lean<{ _id: unknown } | null>();

  if (!targetUser) {
    throw ApiError.notFound("User not found", "NOT_FOUND");
  }

  const targetId = String(targetUser._id);
  const canReadPrivate =
    Boolean(params.viewer) && hasPatScope(params.viewer ?? undefined, "repo:read");
  const isOwner = canReadPrivate && params.viewer!.id === targetId;

  const filter: Record<string, unknown> = isOwner
    ? { owner: targetId }
    : canReadPrivate
      ? {
          owner: targetId,
          $or: [{ visibility: "public" }, { "collaborators.user": params.viewer!.id }],
        }
      : { owner: targetId, visibility: "public" };

  return listRepositories({
    filter,
    cursor: params.cursor,
    limit: params.limit,
  });
}
