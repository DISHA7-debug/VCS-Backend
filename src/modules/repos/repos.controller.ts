import type { Request, Response } from "express";
import {
  createRepository,
  deleteRepositoryByDoc,
  listCollaborators,
  listPublicRepositories,
  removeCollaborator,
  toSafeRepoDto,
  updateRepositorySettings,
  upsertCollaborator,
} from "./repos.service";
import {
  getRepoStarState,
  listRepoStargazers,
  starRepository,
  unstarRepository,
} from "./stars.service";

export async function listPublicReposController(req: Request, res: Response): Promise<void> {
  const query = (res.locals.validated?.query ?? {}) as {
    cursor?: string;
    limit?: number;
    q?: string;
    sort?: "recent" | "stars";
  };

  const result = await listPublicRepositories(query);
  res.setHeader("Cache-Control", "public, max-age=15, stale-while-revalidate=60");
  res.status(200).json(result);
}

export async function createV1RepoController(req: Request, res: Response): Promise<void> {
  const repo = await createRepository({
    ownerId: req.user!.id,
    name: req.body.name,
    description: req.body.description,
    visibility: req.body.visibility,
    defaultBranch: req.body.defaultBranch,
    topics: req.body.topics,
    meta: { ip: req.ip || "", userAgent: req.get("user-agent") || "" },
  });

  res.status(201).json({ repository: repo });
}

export async function getV1RepoController(req: Request, res: Response): Promise<void> {
  res.status(200).json({ repository: toSafeRepoDto(req.repoDoc! as never) });
}

export async function updateV1RepoController(req: Request, res: Response): Promise<void> {
  const updated = await updateRepositorySettings(
    req.repoDoc!,
    req.user!.id,
    {
      description: req.body.description,
      visibility: req.body.visibility,
      defaultBranch: req.body.defaultBranch,
      topics: req.body.topics,
    },
    { ip: req.ip || "", userAgent: req.get("user-agent") || "" }
  );

  res.status(200).json({ repository: updated });
}

export async function deleteV1RepoController(req: Request, res: Response): Promise<void> {
  await deleteRepositoryByDoc(req.repoDoc!, req.user!.id, {
    ip: req.ip || "",
    userAgent: req.get("user-agent") || "",
  });
  res.status(200).json({ ok: true });
}

export async function upsertCollaboratorController(req: Request, res: Response): Promise<void> {
  const { username } = res.locals.validated!.params as { username: string };
  const result = await upsertCollaborator({
    repo: req.repoDoc!,
    actorId: req.user!.id,
    targetUsername: username,
    role: req.body.role,
    meta: { ip: req.ip || "", userAgent: req.get("user-agent") || "" },
  });
  res.status(200).json(result);
}

export async function removeCollaboratorController(req: Request, res: Response): Promise<void> {
  const { username } = res.locals.validated!.params as { username: string };
  await removeCollaborator({
    repo: req.repoDoc!,
    actorId: req.user!.id,
    targetUsername: username,
    meta: { ip: req.ip || "", userAgent: req.get("user-agent") || "" },
  });
  res.status(200).json({ ok: true });
}

export async function listCollaboratorsController(req: Request, res: Response): Promise<void> {
  const result = await listCollaborators(req.repoDoc!);
  res.status(200).json(result);
}

export async function getRepoStarController(req: Request, res: Response): Promise<void> {
  const result = await getRepoStarState({
    repo: req.repoDoc!,
    viewerId: req.user?.id,
  });
  res.status(200).json(result);
}

export async function starRepoController(req: Request, res: Response): Promise<void> {
  const result = await starRepository({
    repo: req.repoDoc!,
    actorId: req.user!.id,
    meta: { ip: req.ip || "", userAgent: req.get("user-agent") || "" },
  });
  res.status(200).json(result);
}

export async function unstarRepoController(req: Request, res: Response): Promise<void> {
  const result = await unstarRepository({
    repo: req.repoDoc!,
    actorId: req.user!.id,
    meta: { ip: req.ip || "", userAgent: req.get("user-agent") || "" },
  });
  res.status(200).json(result);
}

export async function listRepoStargazersController(req: Request, res: Response): Promise<void> {
  const query = (res.locals.validated?.query ?? {}) as { cursor?: string; limit?: number };
  const result = await listRepoStargazers({
    repo: req.repoDoc!,
    cursor: query.cursor,
    limit: query.limit,
  });
  res.status(200).json(result);
}
