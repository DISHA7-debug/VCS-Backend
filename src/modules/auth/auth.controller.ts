import type { Request, Response } from "express";
import {
  loginUser,
  logoutSession,
  refreshSession,
  registerUser,
} from "./auth.service";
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
  await logoutSession(rawToken);
  clearRefreshCookie(res);
  res.status(200).json({ ok: true });
}
