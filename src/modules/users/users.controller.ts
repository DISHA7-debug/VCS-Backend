import type { Request, Response } from "express";
import { getUserActivity } from "./activity.service";
import {
  getPublicUserByUsername,
  getSelfProfile,
  listUserVisibleRepos,
  updateSelfProfile,
} from "./users.service";

export async function getMeController(
  req: Request,
  res: Response
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  const user = await getSelfProfile(req.user!.id);
  res.status(200).json({ user });
}

export async function updateMeController(
  req: Request,
  res: Response
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  const body = (res.locals.validated?.body ?? req.body) as {
    username?: string;
    bio?: string;
    avatarUrl?: string;
  };
  const user = await updateSelfProfile(req.user!.id, {
    username: body.username,
    bio: body.bio,
    avatarUrl: body.avatarUrl,
  });
  res.status(200).json({ user });
}

export async function getUserByUsernameController(
  req: Request,
  res: Response
): Promise<void> {
  const { username } = res.locals.validated!.params as { username: string };
  const user = await getPublicUserByUsername(username);
  res.status(200).json({ user });
}

export async function listUserReposController(
  req: Request,
  res: Response
): Promise<void> {
  const { username } = res.locals.validated!.params as { username: string };
  const query = (res.locals.validated?.query ?? {}) as {
    cursor?: string;
    limit?: number;
  };

  const result = await listUserVisibleRepos({
    username,
    viewer: req.user,
    cursor: query.cursor,
    limit: query.limit,
  });
  res.status(200).json(result);
}

export async function getUserActivityController(
  req: Request,
  res: Response
): Promise<void> {
  const { username } = res.locals.validated!.params as { username: string };
  const query = (res.locals.validated?.query ?? {}) as {
    from?: string;
    to?: string;
  };

  const result = await getUserActivity({
    username,
    viewer: req.user,
    from: query.from,
    to: query.to,
  });
  res.status(200).json(result);
}
