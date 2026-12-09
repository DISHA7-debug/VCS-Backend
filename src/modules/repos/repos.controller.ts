import type { Request, Response } from "express";
import {
  createRepository,
  deleteRepositoryByDoc,
  listPublicRepositories,
  removeCollaborator,
  toSafeRepoDto,
  updateRepositorySettings,
  upsertCollaborator,
} from "./repos.service";

export async function listPublicReposController(
  req: Request,
  res: Response
): Promise<void> {
  const query = (res.locals.validated?.query ?? {}) as {
    cursor?: string;
    limit?: number;
    q?: string;
    sort?: "recent" | "stars";
  };

  const result = await listPublicRepositories(query);
  res.status(200).json(result);
}

export async function createV1RepoController(
  req: Request,
  res: Response
): Promise<void> {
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

export async function getV1RepoController(
  req: Request,
  res: Response
): Promise<void> {
  res.status(200).json({ repository: toSafeRepoDto(req.repoDoc! as never) });
}

export async function updateV1RepoController(
  req: Request,
  res: Response
): Promise<void> {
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

export async function deleteV1RepoController(
  req: Request,
  res: Response
): Promise<void> {
  await deleteRepositoryByDoc(req.repoDoc!, req.user!.id, {
    ip: req.ip || "",
    userAgent: req.get("user-agent") || "",
  });
  res.status(200).json({ ok: true });
}

export async function upsertCollaboratorController(
  req: Request,
  res: Response
): Promise<void> {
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

export async function removeCollaboratorController(
  req: Request,
  res: Response
): Promise<void> {
  const { username } = res.locals.validated!.params as { username: string };
  await removeCollaborator({
    repo: req.repoDoc!,
    actorId: req.user!.id,
    targetUsername: username,
    meta: { ip: req.ip || "", userAgent: req.get("user-agent") || "" },
  });
  res.status(200).json({ ok: true });
}
