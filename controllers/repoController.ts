import type { Request, Response } from "express";
import { LIMITS } from "../src/config/constants";
import { RepositoryModel } from "../src/db/models/Repository";
import { assertRepoPermission } from "../src/middleware/authorize";
import {
  createRepository as createV1Repository,
  deleteRepositoryByDoc,
  toPolicyRepo,
  toSafeRepoDto,
  updateRepositorySettings,
  type SafeRepoDto,
} from "../src/modules/repos/repos.service";
import { can } from "../src/policies/repoPolicy";
import { ApiError } from "../src/utils/apiError";

function markDeprecated(res: Response, successor = "</api/v1/repos>; rel=\"successor-version\""): void {
  res.setHeader("Deprecation", "true");
  res.setHeader("Link", successor);
}

function toLegacyRepoShape(dto: SafeRepoDto) {
  return {
    _id: dto.id,
    name: dto.name,
    description: dto.description,
    visibility: dto.visibility === "public",
    owner: dto.owner,
    starCount: dto.starCount,
    openIssueCount: dto.openIssueCount,
    createdAt: dto.createdAt,
    updatedAt: dto.updatedAt,
  };
}

export async function createRepository(req: Request, res: Response): Promise<void> {
  markDeprecated(res);
  const visibility = req.body.visibility === false ? "private" : "public";
  const repo = await createV1Repository({
    ownerId: req.user!.id,
    name: req.body.name,
    description: req.body.description,
    visibility,
    meta: { ip: req.ip || "", userAgent: req.get("user-agent") || "" },
  });

  res.status(201).json({
    message: "Repository created!",
    repositoryID: repo.id,
  });
}

export async function getAllRepositories(req: Request, res: Response): Promise<void> {
  markDeprecated(res);
  const query = req.user
    ? {
        $or: [
          { visibility: "public" as const },
          { owner: req.user.id },
          { "collaborators.user": req.user.id },
        ],
      }
    : { visibility: "public" as const };

  const docs = await RepositoryModel.find(query)
    .sort({ createdAt: -1 })
    .limit(LIMITS.PAGE_MAX_LIMIT)
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .populate("owner", "username avatarUrl")
    .lean();

  res.status(200).json(docs.map((doc) => toLegacyRepoShape(toSafeRepoDto(doc as never))));
}

export async function fetchRepositoryById(req: Request, res: Response): Promise<void> {
  markDeprecated(res);
  const doc = await RepositoryModel.findById(req.params.id)
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .populate("owner", "username avatarUrl")
    .lean();

  if (!doc) {
    throw ApiError.notFound("Repository not found!", "NOT_FOUND");
  }

  assertRepoPermission(req.user, "repo:view", toPolicyRepo(doc as never));
  res.status(200).json([toLegacyRepoShape(toSafeRepoDto(doc as never))]);
}

export async function fetchRepositoryByName(req: Request, res: Response): Promise<void> {
  markDeprecated(res);
  const name = String(req.params.name || "").trim().toLowerCase();
  const docs = await RepositoryModel.find({ nameLower: name })
    .limit(LIMITS.PAGE_DEFAULT_LIMIT)
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .populate("owner", "username avatarUrl")
    .lean();

  const visible = docs.filter((doc) =>
    can(req.user, "repo:view", toPolicyRepo(doc as never))
  );
  if (visible.length === 0) {
    throw ApiError.notFound("Repository not found!", "NOT_FOUND");
  }

  res
    .status(200)
    .json(visible.map((doc) => toLegacyRepoShape(toSafeRepoDto(doc as never))));
}

export async function fetchRepositoriesForCurrentUser(
  req: Request,
  res: Response
): Promise<void> {
  markDeprecated(res);
  const docs = await RepositoryModel.find({ owner: req.params.userID })
    .limit(LIMITS.PAGE_MAX_LIMIT)
    .maxTimeMS(LIMITS.QUERY_MAX_TIME_MS)
    .populate("owner", "username avatarUrl")
    .lean();

  const visible = docs.filter((doc) =>
    can(req.user, "repo:view", toPolicyRepo(doc as never))
  );
  if (visible.length === 0) {
    throw ApiError.notFound("User Repositories not found!", "NOT_FOUND");
  }

  res.status(200).json({
    message: "Repositories found!",
    repositories: visible.map((doc) =>
      toLegacyRepoShape(toSafeRepoDto(doc as never))
    ),
  });
}

export async function updateRepositoryById(
  req: Request,
  res: Response
): Promise<void> {
  markDeprecated(res);
  const doc = await RepositoryModel.findById(req.params.id);
  if (!doc) {
    throw ApiError.notFound("Repository not found!", "NOT_FOUND");
  }

  assertRepoPermission(req.user, "repo:settings", toPolicyRepo(doc));

  const updated = await updateRepositorySettings(
    doc,
    req.user!.id,
    {
      description: req.body.description,
    },
    { ip: req.ip || "", userAgent: req.get("user-agent") || "" }
  );

  res.status(200).json({
    message: "Repository updated successfully!",
    repository: toLegacyRepoShape(updated),
  });
}

export async function toggleVisibilityById(
  req: Request,
  res: Response
): Promise<void> {
  markDeprecated(res);
  const doc = await RepositoryModel.findById(req.params.id);
  if (!doc) {
    throw ApiError.notFound("Repository not found!", "NOT_FOUND");
  }

  assertRepoPermission(req.user, "repo:settings", toPolicyRepo(doc));

  const updated = await updateRepositorySettings(
    doc,
    req.user!.id,
    {
      visibility: doc.visibility === "public" ? "private" : "public",
    },
    { ip: req.ip || "", userAgent: req.get("user-agent") || "" }
  );

  res.status(200).json({
    message: "Repository visibility toggled successfully!",
    repository: toLegacyRepoShape(updated),
  });
}

export async function deleteRepositoryById(
  req: Request,
  res: Response
): Promise<void> {
  markDeprecated(res);
  const doc = await RepositoryModel.findById(req.params.id);
  if (!doc) {
    throw ApiError.notFound("Repository not found!", "NOT_FOUND");
  }

  assertRepoPermission(req.user, "repo:delete", toPolicyRepo(doc));
  await deleteRepositoryByDoc(doc, req.user!.id, {
    ip: req.ip || "",
    userAgent: req.get("user-agent") || "",
  });

  res.status(200).json({ message: "Repository deleted successfully!" });
}
