import type { Types } from "mongoose";
import { LIMITS } from "../../config/constants";
import { isVerifiedEmailRequiredForPublicRepos } from "../../config/env";
import { BranchModel } from "../../db/models/Branch";
import { CommitModel } from "../../db/models/Commit";
import { IssueModel } from "../../db/models/Issue";
import { IssueCommentModel } from "../../db/models/IssueComment";
import { PullRequestModel } from "../../db/models/PullRequest";
import { PushSessionModel } from "../../db/models/PushSession";
import { RepoBlobModel } from "../../db/models/RepoBlob";
import { RepositoryModel, type RepositoryDocument } from "../../db/models/Repository";
import { StarModel } from "../../db/models/Star";
import { UserModel } from "../../db/models/User";
import { type PolicyRepo } from "../../policies/repoPolicy";
import { bumpCacheVersion, cacheGetOrSet, getCacheVersion } from "../../services/cache/redis";
import { ApiError } from "../../utils/apiError";
import { isMongoDuplicateKey } from "../../utils/mongo";
import {
  buildCursorFilter,
  clampPageLimit,
  decodeCursor,
  encodeCursor,
} from "../../utils/pagination";
import { escapeRegExp } from "../../utils/regex";
import { recordAuditLog } from "../audit/audit.service";
import type { SessionMeta } from "../auth/auth.service";
import { releaseUserStorageBytes } from "../storage/quota.service";
import {
  buildRepoObjectsPrefix,
  createStorageProviderFromEnv,
  type StorageProvider,
} from "../../services/storage";

export interface SafeRepoOwnerDto {
  id: string;
  username: string;
  avatarUrl?: string;
}

export interface SafeRepoDto {
  id: string;
  name: string;
  description: string;
  visibility: "public" | "private";
  defaultBranch: string;
  topics: string[];
  starCount: number;
  openIssueCount: number;
  sizeBytes: number;
  pushedAt: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
  owner: SafeRepoOwnerDto | string;
}

type PopulatedOwner = {
  _id: Types.ObjectId | string;
  username: string;
  avatarUrl?: string;
};

export function extractObjectId(value: unknown): string {
  if (typeof value === "object" && value !== null && "_id" in value) {
    return String((value as { _id: unknown })._id);
  }
  return String(value);
}

export function toPolicyRepo(repo: {
  owner: unknown;
  visibility: "public" | "private";
  collaborators?: Array<{ user: unknown; role: "read" | "write" }>;
}): PolicyRepo {
  return {
    owner: extractObjectId(repo.owner),
    visibility: repo.visibility,
    collaborators: repo.collaborators?.map((c) => ({
      user: extractObjectId(c.user),
      role: c.role,
    })),
  };
}

export function toSafeRepoDto(
  repo: Omit<RepositoryDocument, "owner"> & {
    _id: unknown;
    owner: PopulatedOwner | Types.ObjectId | string;
  }
): SafeRepoDto {
  const ownerField =
    typeof repo.owner === "object" && repo.owner !== null && "username" in repo.owner
      ? {
          id: String(repo.owner._id),
          username: repo.owner.username,
          ...(repo.owner.avatarUrl ? { avatarUrl: repo.owner.avatarUrl } : {}),
        }
      : String(repo.owner);

  return {
    id: String(repo._id),
    name: repo.name,
    description: repo.description ?? "",
    visibility: repo.visibility,
    defaultBranch: repo.defaultBranch ?? "main",
    topics: repo.topics ?? [],
    starCount: repo.starCount ?? 0,
    openIssueCount: repo.openIssueCount ?? 0,
    sizeBytes: repo.sizeBytes ?? 0,
    pushedAt: repo.pushedAt ?? null,
    createdAt: repo.createdAt,
    updatedAt: repo.updatedAt,
    owner: ownerField,
  };
}

export async function assertUserMayPublishPublicRepo(userId: string): Promise<void> {
  if (!isVerifiedEmailRequiredForPublicRepos()) {
    return;
  }
  const user = await UserModel.findById(userId)
    .select("emailVerified")
    .lean<{ emailVerified?: boolean } | null>();
  if (!user?.emailVerified) {
    throw ApiError.forbidden(
      "Please verify your email address before creating or publishing a public repository",
      "EMAIL_NOT_VERIFIED"
    );
  }
}

export async function createRepository(params: {
  ownerId: string;
  name: string;
  description?: string;
  visibility?: "public" | "private";
  defaultBranch?: string;
  topics?: string[];
  meta?: SessionMeta;
}): Promise<SafeRepoDto> {
  const visibility = params.visibility ?? "public";
  if (visibility === "public") {
    await assertUserMayPublishPublicRepo(params.ownerId);
  }

  try {
    const repo = await RepositoryModel.create({
      owner: params.ownerId,
      name: params.name,
      nameLower: params.name.trim().toLowerCase(),
      description: params.description ?? "",
      visibility,
      defaultBranch: params.defaultBranch ?? "main",
      topics: params.topics ?? [],
    });

    await UserModel.findByIdAndUpdate(params.ownerId, {
      $inc: { "counts.repos": 1 },
    });

    const populated = await RepositoryModel.findById(repo._id)
      .populate("owner", "username avatarUrl")
      .lean();

    await recordAuditLog({
      actor: params.ownerId,
      action: "repo.created",
      target: String(repo._id),
      ip: params.meta?.ip,
      userAgent: params.meta?.userAgent,
    });

    await bumpCacheVersion("explore");

    return toSafeRepoDto(populated as never);
  } catch (err) {
    if (isMongoDuplicateKey(err)) {
      throw ApiError.conflict(
        "Repository with this name already exists for this owner",
        "REPO_EXISTS"
      );
    }
    throw err;
  }
}

export async function listRepositories(params: {
  filter: Record<string, unknown>;
  cursor?: string;
  limit?: number;
  sort?: "recent" | "stars";
}): Promise<{ items: SafeRepoDto[]; nextCursor: string | null }> {
  const limit = clampPageLimit(params.limit);
  const decoded = decodeCursor(params.cursor);
  const cursorFilter = buildCursorFilter(decoded);

  const queryFilter = cursorFilter ? { $and: [params.filter, cursorFilter] } : params.filter;

  const sortSpec: Record<string, 1 | -1> =
    params.sort === "stars" && !decoded
      ? { starCount: -1, createdAt: -1, _id: -1 }
      : { createdAt: -1, _id: -1 };

  const docs = await RepositoryModel.find(queryFilter)
    .sort(sortSpec)
    .limit(limit + 1)
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .populate("owner", "username avatarUrl")
    .lean();

  const hasMore = docs.length > limit;
  const pageDocs = hasMore ? docs.slice(0, limit) : docs;
  const last = pageDocs[pageDocs.length - 1] as { createdAt?: Date; _id: unknown } | undefined;

  return {
    items: pageDocs.map((doc) => toSafeRepoDto(doc as never)),
    nextCursor:
      hasMore && last?.createdAt ? encodeCursor(new Date(last.createdAt), String(last._id)) : null,
  };
}

export async function listPublicRepositories(params: {
  cursor?: string;
  limit?: number;
  q?: string;
  sort?: "recent" | "stars";
}): Promise<{ items: SafeRepoDto[]; nextCursor: string | null }> {
  const filter: Record<string, unknown> = { visibility: "public" };
  const trimmedQ = params.q?.trim() ?? "";
  if (trimmedQ.length > 0) {
    // eslint-disable-next-line security/detect-non-literal-regexp -- escaped with escapeRegExp()
    const safeRegex = new RegExp(escapeRegExp(trimmedQ), "i");
    filter.$or = [{ name: safeRegex }, { description: safeRegex }];
  }

  const runQuery = () =>
    listRepositories({
      filter,
      cursor: params.cursor,
      limit: params.limit,
      sort: params.sort,
    });

  if (!params.cursor && trimmedQ.length === 0) {
    const version = await getCacheVersion("explore");
    const limit = clampPageLimit(params.limit);
    const sort = params.sort ?? "recent";
    return cacheGetOrSet(`rs:explore:v${version}:${sort}:${limit}`, 20, runQuery);
  }

  return runQuery();
}

export async function findRepoDocByOwnerAndName(
  ownerUsername: string,
  repoName: string
): Promise<RepositoryDocument | null> {
  const owner = await UserModel.findOne({
    username: ownerUsername.trim().toLowerCase(),
  })
    .select("_id")
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .lean<{ _id: Types.ObjectId } | null>();

  if (!owner) return null;

  return RepositoryModel.findOne({
    owner: owner._id,
    nameLower: repoName.trim().toLowerCase(),
  })
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .populate("owner", "username avatarUrl");
}

export async function updateRepositorySettings(
  repo: RepositoryDocument,
  actorId: string,
  updates: {
    description?: string;
    visibility?: "public" | "private";
    defaultBranch?: string;
    topics?: string[];
  },
  meta: SessionMeta = {}
): Promise<SafeRepoDto> {
  const setFields: Record<string, unknown> = {};
  if (updates.description !== undefined) {
    setFields.description = updates.description;
  }
  if (updates.visibility !== undefined) {
    if (updates.visibility === "public" && repo.visibility !== "public") {
      await assertUserMayPublishPublicRepo(actorId);
    }
    setFields.visibility = updates.visibility;
  }
  if (updates.defaultBranch !== undefined) {
    setFields.defaultBranch = updates.defaultBranch;
  }
  if (updates.topics !== undefined) {
    setFields.topics = updates.topics;
  }

  const updated = await RepositoryModel.findByIdAndUpdate(
    repo._id,
    { $set: setFields },
    { returnDocument: "after", runValidators: true }
  )
    .populate("owner", "username avatarUrl")
    .lean();

  if (!updated) {
    throw ApiError.notFound("Repository not found", "NOT_FOUND");
  }

  await recordAuditLog({
    actor: actorId,
    action: "repo.settings.updated",
    target: String(repo._id),
    ip: meta.ip,
    userAgent: meta.userAgent,
  });

  await bumpCacheVersion("explore");

  return toSafeRepoDto(updated as never);
}

export async function deleteRepositoryByDoc(
  repo: RepositoryDocument,
  actorId: string,
  meta: SessionMeta = {},
  storage?: StorageProvider
): Promise<void> {
  const repoId = extractObjectId(repo._id);
  const ownerId = extractObjectId(repo.owner);
  const reclaimedBytes = repo.sizeBytes ?? 0;

  const hasAzureStorage =
    process.env.STORAGE_PROVIDER === "azure" ||
    Boolean(process.env.AZURE_STORAGE_CONNECTION_STRING) ||
    Boolean(process.env.AZURE_STORAGE_ACCOUNT_NAME);
  if (
    storage ||
    process.env.S3_ENDPOINT ||
    hasAzureStorage ||
    (process.env.NODE_ENV !== "test" && process.env.S3_BUCKET)
  ) {
    const provider = storage ?? createStorageProviderFromEnv();
    await provider.deletePrefix(buildRepoObjectsPrefix(repoId));
  }

  await Promise.all([
    IssueModel.deleteMany({ repo: repo._id }),
    IssueCommentModel.deleteMany({ repo: repo._id }),
    PullRequestModel.deleteMany({ repo: repo._id }),
    CommitModel.deleteMany({ repo: repo._id }),
    BranchModel.deleteMany({ repo: repo._id }),
    RepoBlobModel.deleteMany({ repo: repo._id }),
    PushSessionModel.deleteMany({ repo: repo._id }),
    StarModel.deleteMany({ repo: repo._id }),
  ]);
  await RepositoryModel.deleteOne({ _id: repo._id });
  await UserModel.updateOne(
    { _id: ownerId, "counts.repos": { $gt: 0 } },
    { $inc: { "counts.repos": -1 } }
  );
  await releaseUserStorageBytes(ownerId, reclaimedBytes);

  await recordAuditLog({
    actor: actorId,
    action: "repo.deleted",
    target: repoId,
    ip: meta.ip,
    userAgent: meta.userAgent,
  });

  await bumpCacheVersion("explore");
}

export async function upsertCollaborator(params: {
  repo: RepositoryDocument;
  actorId: string;
  targetUsername: string;
  role: "read" | "write";
  meta?: SessionMeta;
}): Promise<{ collaborators: Array<{ userId: string; username: string; role: string }> }> {
  const targetUser = await UserModel.findOne({
    username: params.targetUsername.trim().toLowerCase(),
  })
    .select("_id username")
    .lean<{ _id: Types.ObjectId; username: string } | null>();

  if (!targetUser) {
    throw ApiError.notFound("Collaborator user not found", "NOT_FOUND");
  }

  if (String(targetUser._id) === extractObjectId(params.repo.owner)) {
    throw ApiError.badRequest(
      "INVALID_COLLABORATOR",
      "Repository owner cannot be added as a collaborator"
    );
  }

  const existingIdx = params.repo.collaborators.findIndex(
    (entry) => extractObjectId(entry.user) === String(targetUser._id)
  );
  if (existingIdx >= 0 && params.repo.collaborators[existingIdx]) {
    params.repo.collaborators[existingIdx].role = params.role;
  } else {
    params.repo.collaborators.push({ user: targetUser._id, role: params.role });
  }
  await params.repo.save();

  await recordAuditLog({
    actor: params.actorId,
    action: "repo.collaborator.updated",
    target: `${String(params.repo._id)}:${String(targetUser._id)}:${params.role}`,
    ip: params.meta?.ip,
    userAgent: params.meta?.userAgent,
  });

  const populated = await RepositoryModel.findById(params.repo._id)
    .populate("collaborators.user", "username")
    .lean<{
      collaborators: Array<{
        user: { _id: unknown; username: string };
        role: string;
      }>;
    } | null>();

  return {
    collaborators:
      populated?.collaborators.map((c) => ({
        userId: String(c.user._id),
        username: c.user.username,
        role: c.role,
      })) ?? [],
  };
}

export async function listCollaborators(repo: RepositoryDocument): Promise<{
  collaborators: Array<{ userId: string; username: string; role: string }>;
}> {
  const populated = await RepositoryModel.findById(repo._id)
    .populate("collaborators.user", "username")
    .lean<{
      collaborators: Array<{
        user: { _id: unknown; username: string } | null;
        role: string;
      }>;
    } | null>();

  return {
    collaborators:
      populated?.collaborators
        .filter((c): c is { user: { _id: unknown; username: string }; role: string } =>
          Boolean(c.user?._id)
        )
        .map((c) => ({
          userId: String(c.user._id),
          username: c.user.username,
          role: c.role,
        })) ?? [],
  };
}

export async function removeCollaborator(params: {
  repo: RepositoryDocument;
  actorId: string;
  targetUsername: string;
  meta?: SessionMeta;
}): Promise<void> {
  const targetUser = await UserModel.findOne({
    username: params.targetUsername.trim().toLowerCase(),
  })
    .select("_id")
    .lean<{ _id: Types.ObjectId } | null>();

  if (!targetUser) {
    throw ApiError.notFound("Collaborator user not found", "NOT_FOUND");
  }

  await RepositoryModel.updateOne(
    { _id: params.repo._id },
    { $pull: { collaborators: { user: targetUser._id } } }
  );

  await recordAuditLog({
    actor: params.actorId,
    action: "repo.collaborator.removed",
    target: `${String(params.repo._id)}:${String(targetUser._id)}`,
    ip: params.meta?.ip,
    userAgent: params.meta?.userAgent,
  });
}
