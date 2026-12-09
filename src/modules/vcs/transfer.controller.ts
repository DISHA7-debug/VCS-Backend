import type { Request, Response } from "express";
import {
  finalizePush,
  getBlobDownloadUrls,
  initPush,
  planPull,
  type PushFinalizeInput,
  type PushInitInput,
} from "./transfer.service";

export async function pushInitController(
  req: Request,
  res: Response
): Promise<void> {
  const input = (res.locals.validated?.body ?? req.body) as PushInitInput;
  const result = await initPush({
    repo: req.repoDoc!,
    actorId: req.user!.id,
    input,
  });
  res.status(200).json(result);
}

export async function pushFinalizeController(
  req: Request,
  res: Response
): Promise<void> {
  const input = (res.locals.validated?.body ?? req.body) as PushFinalizeInput;
  const result = await finalizePush({
    repo: req.repoDoc!,
    actorId: req.user!.id,
    input,
    meta: { ip: req.ip || "", userAgent: req.get("user-agent") || "" },
  });
  res.status(200).json(result);
}

export async function pullPlanController(
  req: Request,
  res: Response
): Promise<void> {
  const query = (res.locals.validated?.query ?? {}) as {
    branch?: string;
    have?: string;
  };
  const result = await planPull({
    repo: req.repoDoc!,
    branch: query.branch,
    have: query.have ?? null,
  });
  res.status(200).json(result);
}

export async function blobDownloadUrlsController(
  req: Request,
  res: Response
): Promise<void> {
  const body = (res.locals.validated?.body ?? req.body) as {
    hashes: string[];
  };
  const result = await getBlobDownloadUrls({
    repo: req.repoDoc!,
    hashes: body.hashes,
  });
  res.status(200).json(result);
}
