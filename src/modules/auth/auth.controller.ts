import type { Request, Response } from "express";
import {
  listUserSessions,
  loginUser,
  logoutAllSessions,
  logoutSession,
  refreshSession,
  registerUser,
  revokeUserSession,
} from "./auth.service";
import {
  extractBearerToken,
  resolveActiveSessionUser,
} from "./requireSessionAuth";
import {
  REFRESH_COOKIE_NAME,
  clearRefreshCookie,
  setRefreshCookie,
} from "./tokens";

function getSessionMeta(req: Request) {
  return {
    userAgent: req.get("user-agent") || "",
    ip: req.ip || "",
  };
}

export async function registerController(req: Request, res: Response): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  const result = await registerUser(req.body, getSessionMeta(req));

  if (result.neutral) {
    res.status(202).json({ message: result.message });
    return;
  }

  setRefreshCookie(res, result.rawRefreshToken);
  res.status(201).json({
    accessToken: result.accessToken,
    user: result.user,
  });
}

export async function loginController(req: Request, res: Response): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  const result = await loginUser(req.body, getSessionMeta(req));
  setRefreshCookie(res, result.rawRefreshToken);
  res.status(200).json({
    accessToken: result.accessToken,
    user: result.user,
  });
}

export async function refreshController(req: Request, res: Response): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  const rawToken = req.cookies?.[REFRESH_COOKIE_NAME] as string | undefined;

  try {
    const result = await refreshSession(rawToken, getSessionMeta(req));
    setRefreshCookie(res, result.rawRefreshToken);
    res.status(200).json({
      accessToken: result.accessToken,
      user: result.user,
    });
  } catch (err) {
    clearRefreshCookie(res);
    throw err;
  }
}

export async function logoutController(req: Request, res: Response): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  const rawToken = req.cookies?.[REFRESH_COOKIE_NAME] as string | undefined;
  await logoutSession(rawToken, getSessionMeta(req));
  clearRefreshCookie(res);
  res.status(200).json({ ok: true });
}

export async function logoutAllController(req: Request, res: Response): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  const bearerToken = extractBearerToken(req);
  const bearerUser = bearerToken
    ? await resolveActiveSessionUser(bearerToken)
    : null;
  const rawToken = req.cookies?.[REFRESH_COOKIE_NAME] as string | undefined;

  await logoutAllSessions({
    userId: bearerUser?.id,
    rawRefreshToken: rawToken,
    meta: getSessionMeta(req),
  });
  clearRefreshCookie(res);
  res.status(200).json({ ok: true });
}

export async function listSessionsController(req: Request, res: Response): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  const userId = req.sessionUser!.id;
  const sessions = await listUserSessions(userId);
  res.status(200).json({ sessions });
}

export async function revokeSessionController(req: Request, res: Response): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  const userId = req.sessionUser!.id;
  const { familyId } = res.locals.validated!.params as { familyId: string };
  await revokeUserSession(userId, familyId, getSessionMeta(req));
  res.status(200).json({ ok: true });
}
