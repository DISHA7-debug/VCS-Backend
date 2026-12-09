import type { Request, Response } from "express";
import {
  createPersonalAccessToken,
  listUserPersonalAccessTokens,
  revokePersonalAccessToken,
} from "./tokens.service";

export async function listPatsController(
  req: Request,
  res: Response
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  const tokens = await listUserPersonalAccessTokens(req.user!.id);
  res.status(200).json({ tokens });
}

export async function createPatController(
  req: Request,
  res: Response
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  const result = await createPersonalAccessToken({
    userId: req.user!.id,
    name: req.body.name,
    scopes: req.body.scopes,
    expiresInDays: req.body.expiresInDays,
    meta: { ip: req.ip || "", userAgent: req.get("user-agent") || "" },
  });

  res.status(201).json({
    token: result.rawToken,
    personalAccessToken: result.token,
  });
}

export async function revokePatController(
  req: Request,
  res: Response
): Promise<void> {
  res.setHeader("Cache-Control", "no-store");
  const { id } = res.locals.validated!.params as { id: string };
  await revokePersonalAccessToken({
    userId: req.user!.id,
    tokenId: id,
    meta: { ip: req.ip || "", userAgent: req.get("user-agent") || "" },
  });
  res.status(200).json({ ok: true });
}
