import { getRepoQuotaBytes, getUserQuotaBytes } from "../../config/env";
import { RepositoryModel } from "../../db/models/Repository";
import { UserModel } from "../../db/models/User";
import { ApiError } from "../../utils/apiError";

export async function assertStorageQuotaAvailable(params: {
  repoId: string;
  userId: string;
  additionalBytes: number;
}): Promise<void> {
  if (params.additionalBytes < 0 || !Number.isInteger(params.additionalBytes)) {
    throw ApiError.badRequest("INVALID_SIZE", "additionalBytes must be a non-negative integer");
  }
  if (params.additionalBytes === 0) {
    return;
  }

  const repoQuota = getRepoQuotaBytes();
  const userQuota = getUserQuotaBytes();

  const [repo, user] = await Promise.all([
    RepositoryModel.findById(params.repoId)
      .select("sizeBytes")
      .lean<{ sizeBytes?: number } | null>(),
    UserModel.findById(params.userId)
      .select("counts.storageBytes")
      .lean<{ counts?: { storageBytes?: number } } | null>(),
  ]);

  if (!repo) {
    throw ApiError.notFound("Repository not found", "NOT_FOUND");
  }
  if (!user) {
    throw ApiError.notFound("User not found", "NOT_FOUND");
  }

  const currentRepoBytes = repo.sizeBytes ?? 0;
  if (currentRepoBytes + params.additionalBytes > repoQuota) {
    throw new ApiError(
      413,
      "REPO_QUOTA_EXCEEDED",
      `Repository storage quota (${repoQuota} bytes) exceeded`
    );
  }

  const currentUserBytes = user.counts?.storageBytes ?? 0;
  if (currentUserBytes + params.additionalBytes > userQuota) {
    throw new ApiError(
      413,
      "USER_QUOTA_EXCEEDED",
      `User storage quota (${userQuota} bytes) exceeded`
    );
  }
}

export async function reserveStorageQuotaAtomic(params: {
  repoId: string;
  userId: string;
  additionalBytes: number;
}): Promise<{ repoSizeBytes: number; userStorageBytes: number }> {
  if (params.additionalBytes < 0 || !Number.isInteger(params.additionalBytes)) {
    throw ApiError.badRequest("INVALID_SIZE", "additionalBytes must be a non-negative integer");
  }

  const repoQuota = getRepoQuotaBytes();
  const userQuota = getUserQuotaBytes();

  if (params.additionalBytes === 0) {
    const [repo, user] = await Promise.all([
      RepositoryModel.findById(params.repoId).select("sizeBytes").lean<{ sizeBytes?: number } | null>(),
      UserModel.findById(params.userId).select("counts.storageBytes").lean<{ counts?: { storageBytes?: number } } | null>(),
    ]);
    return {
      repoSizeBytes: repo?.sizeBytes ?? 0,
      userStorageBytes: user?.counts?.storageBytes ?? 0,
    };
  }

  const maxAllowedRepoBefore = repoQuota - params.additionalBytes;
  if (maxAllowedRepoBefore < 0) {
    throw new ApiError(
      413,
      "REPO_QUOTA_EXCEEDED",
      `Repository storage quota (${repoQuota} bytes) exceeded`
    );
  }

  const maxAllowedUserBefore = userQuota - params.additionalBytes;
  if (maxAllowedUserBefore < 0) {
    throw new ApiError(
      413,
      "USER_QUOTA_EXCEEDED",
      `User storage quota (${userQuota} bytes) exceeded`
    );
  }

  const updatedRepo = await RepositoryModel.findOneAndUpdate(
    { _id: params.repoId, sizeBytes: { $lte: maxAllowedRepoBefore } },
    { $inc: { sizeBytes: params.additionalBytes } },
    { returnDocument: "after" }
  )
    .select("sizeBytes")
    .lean<{ sizeBytes: number } | null>();

  if (!updatedRepo) {
    const exists = await RepositoryModel.exists({ _id: params.repoId });
    if (!exists) {
      throw ApiError.notFound("Repository not found", "NOT_FOUND");
    }
    throw new ApiError(
      413,
      "REPO_QUOTA_EXCEEDED",
      `Repository storage quota (${repoQuota} bytes) exceeded`
    );
  }

  const updatedUser = await UserModel.findOneAndUpdate(
    {
      _id: params.userId,
      "counts.storageBytes": { $lte: maxAllowedUserBefore },
    },
    { $inc: { "counts.storageBytes": params.additionalBytes } },
    { returnDocument: "after" }
  )
    .select("counts.storageBytes")
    .lean<{ counts?: { storageBytes?: number } } | null>();

  if (!updatedUser) {
    // Roll back repo reservation cleanly so partial updates never persist
    await RepositoryModel.updateOne(
      { _id: params.repoId },
      { $inc: { sizeBytes: -params.additionalBytes } }
    );
    const exists = await UserModel.exists({ _id: params.userId });
    if (!exists) {
      throw ApiError.notFound("User not found", "NOT_FOUND");
    }
    throw new ApiError(
      413,
      "USER_QUOTA_EXCEEDED",
      `User storage quota (${userQuota} bytes) exceeded`
    );
  }

  return {
    repoSizeBytes: updatedRepo.sizeBytes,
    userStorageBytes: updatedUser.counts?.storageBytes ?? 0,
  };
}

export async function releaseUserStorageBytes(
  userId: string,
  bytes: number
): Promise<void> {
  if (bytes <= 0) return;
  await UserModel.updateOne(
    { _id: userId },
    [
      {
        $set: {
          "counts.storageBytes": {
            $max: [
              0,
              { $subtract: [{ $ifNull: ["$counts.storageBytes", 0] }, bytes] },
            ],
          },
        },
      },
    ],
    { updatePipeline: true }
  );
}

export async function releaseRepoStorageBytes(
  repoId: string,
  userId: string,
  bytes: number
): Promise<void> {
  if (bytes <= 0) return;
  await Promise.all([
    RepositoryModel.updateOne(
      { _id: repoId },
      [
        {
          $set: {
            sizeBytes: {
              $max: [0, { $subtract: [{ $ifNull: ["$sizeBytes", 0] }, bytes] }],
            },
          },
        },
      ],
      { updatePipeline: true }
    ),
    releaseUserStorageBytes(userId, bytes),
  ]);
}
