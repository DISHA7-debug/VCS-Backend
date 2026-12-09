import { LIMITS } from "../../config/constants";
import { UserModel, type UserDocument } from "../../db/models/User";
import {
  hasPatScope,
  type AuthenticatedUser,
} from "../../middleware/authenticate";
import { ApiError } from "../../utils/apiError";
import { toSafeUserDto, type SafeUserDto } from "../auth/auth.service";
import { listRepositories, type SafeRepoDto } from "../repos/repos.service";

export interface SelfUserDto extends SafeUserDto {
  email: string;
}

export function toSelfUserDto(user: UserDocument): SelfUserDto {
  return {
    ...toSafeUserDto(user),
    email: user.email,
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
  updates: { bio?: string; avatarUrl?: string }
): Promise<SelfUserDto> {
  const setFields: Record<string, unknown> = {};
  if (updates.bio !== undefined) setFields.bio = updates.bio;
  if (updates.avatarUrl !== undefined) setFields.avatarUrl = updates.avatarUrl;

  const user = await UserModel.findByIdAndUpdate(
    userId,
    { $set: setFields },
    { returnDocument: "after", runValidators: true }
  );

  if (!user) {
    throw ApiError.notFound("User not found", "NOT_FOUND");
  }
  return toSelfUserDto(user);
}

export async function getPublicUserByUsername(
  username: string
): Promise<SafeUserDto> {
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
          $or: [
            { visibility: "public" },
            { "collaborators.user": params.viewer!.id },
          ],
        }
      : { owner: targetId, visibility: "public" };

  return listRepositories({
    filter,
    cursor: params.cursor,
    limit: params.limit,
  });
}
