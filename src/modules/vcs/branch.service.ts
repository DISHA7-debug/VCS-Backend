import { isSha256Hex } from "@reposphere/core";
import { LIMITS } from "../../config/constants";
import { BranchModel, type BranchDocument } from "../../db/models/Branch";
import { CommitModel } from "../../db/models/Commit";
import { RepositoryModel } from "../../db/models/Repository";
import { ApiError } from "../../utils/apiError";
import { isMongoDuplicateKey } from "../../utils/mongo";

const BRANCH_NAME_REGEX = /^[A-Za-z0-9._/-]{1,120}$/;

export function validateBranchName(rawName: string): string {
  const name = rawName.trim();
  if (
    !BRANCH_NAME_REGEX.test(name) ||
    name.startsWith("/") ||
    name.endsWith("/") ||
    name.startsWith(".") ||
    name.includes("..") ||
    name.includes("//") ||
    name.endsWith(".lock")
  ) {
    throw ApiError.badRequest(
      "INVALID_BRANCH_NAME",
      `Invalid branch name '${rawName}'`
    );
  }
  return name;
}

export async function listRepoBranches(repoId: string): Promise<BranchDocument[]> {
  return BranchModel.find({ repo: repoId })
    .sort({ name: 1 })
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS);
}

export async function findRepoBranch(
  repoId: string,
  branchName: string
): Promise<BranchDocument | null> {
  const name = validateBranchName(branchName);
  return BranchModel.findOne({ repo: repoId, name }).maxTimeMS(
    LIMITS.QUERY_MAX_TIME_MS
  );
}

export async function createRepoBranch(params: {
  repoId: string;
  name: string;
  head: string;
}): Promise<BranchDocument> {
  const name = validateBranchName(params.name);
  if (!isSha256Hex(params.head)) {
    throw ApiError.badRequest("INVALID_HASH", "Branch head must be a valid SHA-256 hash");
  }

  const commitExists = await CommitModel.exists({
    repo: params.repoId,
    hash: params.head,
  });
  if (!commitExists) {
    throw ApiError.notFound("Target commit not found in repository", "COMMIT_NOT_FOUND");
  }

  try {
    return await BranchModel.create({
      repo: params.repoId,
      name,
      head: params.head,
      protected: false,
    });
  } catch (err) {
    if (isMongoDuplicateKey(err)) {
      throw ApiError.conflict(`Branch '${name}' already exists`, "BRANCH_EXISTS");
    }
    throw err;
  }
}

export async function updateBranchHeadOptimistic(params: {
  repoId: string;
  name: string;
  expectedOldHead: string | null;
  newHead: string;
}): Promise<BranchDocument> {
  const name = validateBranchName(params.name);
  if (!isSha256Hex(params.newHead)) {
    throw ApiError.badRequest("INVALID_HASH", "New head must be a valid SHA-256 hash");
  }
  if (params.expectedOldHead !== null && !isSha256Hex(params.expectedOldHead)) {
    throw ApiError.badRequest(
      "INVALID_HASH",
      "expectedOldHead must be null or a valid SHA-256 hash"
    );
  }

  const targetCommit = await CommitModel.exists({
    repo: params.repoId,
    hash: params.newHead,
  });
  if (!targetCommit) {
    throw ApiError.badRequest(
      "COMMIT_NOT_FOUND",
      `Target head commit '${params.newHead}' has not been recorded for this repository`
    );
  }

  let updatedBranch: BranchDocument | null;

  if (params.expectedOldHead === null) {
    try {
      updatedBranch = await BranchModel.create({
        repo: params.repoId,
        name,
        head: params.newHead,
        protected: false,
      });
    } catch (err) {
      if (isMongoDuplicateKey(err)) {
        throw ApiError.conflict(
          "Branch already exists (non-fast-forward)",
          "NON_FAST_FORWARD"
        );
      }
      throw err;
    }
  } else {
    const existing = await BranchModel.findOne({ repo: params.repoId, name }).select(
      "protected"
    );
    if (!existing) {
      throw ApiError.conflict(
        "Branch state changed concurrently (non-fast-forward)",
        "NON_FAST_FORWARD"
      );
    }
    if (existing.protected) {
      throw ApiError.forbidden(
        `Branch '${name}' is protected`,
        "PROTECTED_BRANCH"
      );
    }

    updatedBranch = await BranchModel.findOneAndUpdate(
      { repo: params.repoId, name, head: params.expectedOldHead },
      { $set: { head: params.newHead } },
      { returnDocument: "after" }
    );

    if (!updatedBranch) {
      throw ApiError.conflict(
        "Branch head changed concurrently (non-fast-forward)",
        "NON_FAST_FORWARD"
      );
    }
  }

  await RepositoryModel.updateOne(
    { _id: params.repoId },
    { $set: { pushedAt: new Date() } }
  );

  return updatedBranch;
}

export async function deleteRepoBranch(
  repoId: string,
  branchName: string,
  defaultBranch = "main"
): Promise<void> {
  const name = validateBranchName(branchName);
  if (name === defaultBranch) {
    throw ApiError.badRequest(
      "CANNOT_DELETE_DEFAULT_BRANCH",
      "Cannot delete the repository default branch"
    );
  }

  const branch = await BranchModel.findOne({ repo: repoId, name });
  if (!branch) {
    throw ApiError.notFound("Branch not found", "NOT_FOUND");
  }
  if (branch.protected) {
    throw ApiError.forbidden("Cannot delete a protected branch", "PROTECTED_BRANCH");
  }

  await BranchModel.deleteOne({ _id: branch._id });
}
