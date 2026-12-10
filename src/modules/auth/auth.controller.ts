import type { Request, Response } from "express";
import { ApiError } from "../../utils/apiError";
import {
  listUserSessions,
  loginUser,
  logoutAllSessions,
  logoutSession,
  refreshSession,
  registerUser,
  requestPasswordReset,
  resendVerificationEmail,
  resetPasswordWithToken,
  revokeUserSession,
  verifyEmailToken,
} from "./auth.service";
import {
  extractBearerToken,
  resolveActiveSessionUser,
} from "../../middleware/authenticate";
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
    if (
      !(err instanceof ApiError && err.statusCode === 409 && err.code === "REFRESH_RACE")
    ) {
      clearRefreshCookie(res);
    }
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
  const userId = req.user!.id;
  const sessions = await listUserSessions(userId);
  res.status(200).json({ sessions });
}

export async function revokeSessionController(req: Request, res: Response): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  const userId = req.user!.id;
  const { familyId } = res.locals.validated!.params as { familyId: string };
  await revokeUserSession(userId, familyId, getSessionMeta(req));
  res.status(200).json({ ok: true });
}

export async function verifyEmailController(req: Request, res: Response): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  await verifyEmailToken(req.body.token, getSessionMeta(req));
  res.status(200).json({ ok: true });
}

export async function resendVerificationController(
  req: Request,
  res: Response
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  await resendVerificationEmail({
    userId: req.user?.id,
    email: req.body?.email,
  });
  res.status(202).json({
    message:
      "If the account exists and is unverified, a verification email has been sent.",
  });
}

export async function forgotPasswordController(
  req: Request,
  res: Response
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  await requestPasswordReset(req.body.email, getSessionMeta(req));
  res.status(202).json({
    message:
      "If an account exists for that email, a password reset link has been sent.",
  });
}

export async function resetPasswordController(
  req: Request,
  res: Response
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  await resetPasswordWithToken(req.body, getSessionMeta(req));
  clearRefreshCookie(res);
  res.status(200).json({ ok: true });
}
