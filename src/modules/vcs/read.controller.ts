import type { Request, Response } from "express";
import { SHA256_HEX_REGEX } from "@reposphere/core";
import {
  compareRepoRefs,
  getRepoCommitDetail,
  listBranchesForRead,
  listRepoBranchCommits,
  readRepoBlob,
  readRepoTree,
} from "./read.service";

export async function listBranchesController(req: Request, res: Response): Promise<void> {
  const result = await listBranchesForRead(req.repoDoc!);
  res.status(200).json(result);
}

export async function listCommitsController(req: Request, res: Response): Promise<void> {
  const query = (res.locals.validated?.query ?? {}) as {
    branch?: string;
    cursor?: string;
    limit?: number;
  };
  const result = await listRepoBranchCommits({
    repo: req.repoDoc!,
    branch: query.branch,
    cursor: query.cursor,
    limit: query.limit,
  });
  res.status(200).json(result);
}

export async function getCommitDetailController(req: Request, res: Response): Promise<void> {
  const params = (res.locals.validated?.params ?? req.params) as { hash: string };
  const result = await getRepoCommitDetail({
    repo: req.repoDoc!,
    hash: params.hash,
  });
  res.setHeader(
    "Cache-Control",
    req.repoDoc!.visibility === "public"
      ? "public, max-age=300, stale-while-revalidate=60"
      : "private, max-age=300"
  );
  res.status(200).json(result);
}

export async function readTreeController(req: Request, res: Response): Promise<void> {
  const params = (res.locals.validated?.params ?? req.params) as {
    ref: string;
    path?: string | string[];
  };
  const result = await readRepoTree({
    repo: req.repoDoc!,
    ref: params.ref,
    rawPath: params.path,
  });
  res.status(200).json(result);
}

export async function readBlobController(req: Request, res: Response): Promise<void> {
  const params = (res.locals.validated?.params ?? req.params) as {
    ref: string;
    path: string | string[];
  };
  const query = (res.locals.validated?.query ?? {}) as {
    download?: string;
    raw?: string;
  };
  const forceDownload = query.download === "1" || query.download === "true";
  const rawMode = query.raw === "1" || query.raw === "true";

  const result = await readRepoBlob({
    repo: req.repoDoc!,
    ref: params.ref,
    rawPath: params.path,
    download: forceDownload,
  });

  const isHashRef = SHA256_HEX_REGEX.test(params.ref.trim());
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Cache-Control",
    req.repoDoc!.visibility === "public"
      ? isHashRef
        ? "public, max-age=31536000, immutable"
        : "public, max-age=30, stale-while-revalidate=120"
      : "private, max-age=30"
  );
  if (result.mode === "presigned") {
    res.setHeader("Content-Disposition", `attachment; filename="${result.filename}"`);
    res.status(200).json(result);
    return;
  }

  if (rawMode) {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.status(200).send(result.content);
    return;
  }

  res.status(200).json(result);
}

export async function compareRefsController(req: Request, res: Response): Promise<void> {
  const params = (res.locals.validated?.params ?? req.params) as { range: string };
  const result = await compareRepoRefs({
    repo: req.repoDoc!,
    range: params.range,
  });
  res.status(200).json(result);
}
