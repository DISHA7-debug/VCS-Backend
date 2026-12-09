import crypto from "node:crypto";
import { LIMITS } from "../../config/constants";
import {
  PersonalAccessTokenModel,
  type PatScope,
  type PersonalAccessTokenDocument,
} from "../../db/models/PersonalAccessToken";
import { ApiError } from "../../utils/apiError";
import { recordAuditLog } from "../audit/audit.service";
import type { SessionMeta } from "../auth/auth.service";
import { hashOpaqueToken } from "../auth/tokens";

export const PAT_FORMAT_REGEX = /^rsp_([a-f0-9]{8})_[a-f0-9]{32,}$/;

export interface SafePatDto {
  id: string;
  name: string;
  prefix: string;
  scopes: PatScope[];
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  revokedAt: Date | null;
  createdAt?: Date;
}

export function toSafePatDto(
  doc: Pick<
    PersonalAccessTokenDocument,
    "_id" | "name" | "prefix" | "scopes" | "expiresAt" | "lastUsedAt" | "revokedAt" | "createdAt"
  >
): SafePatDto {
  return {
    id: String(doc._id),
    name: doc.name,
    prefix: doc.prefix,
    scopes: [...doc.scopes],
    expiresAt: doc.expiresAt ?? null,
    lastUsedAt: doc.lastUsedAt ?? null,
    revokedAt: doc.revokedAt ?? null,
    createdAt: doc.createdAt,
  };
}

export function generatePersonalAccessToken(): {
  rawToken: string;
  prefix: string;
  tokenHash: string;
} {
  const prefix = crypto.randomBytes(4).toString("hex");
  const secret = crypto.randomBytes(24).toString("hex");
  const rawToken = `rsp_${prefix}_${secret}`;
  const tokenHash = hashOpaqueToken(rawToken);
  return { rawToken, prefix, tokenHash };
}

export async function createPersonalAccessToken(params: {
  userId: string;
  name: string;
  scopes: PatScope[];
  expiresInDays?: number;
  meta?: SessionMeta;
}): Promise<{ rawToken: string; token: SafePatDto }> {
  const { rawToken, prefix, tokenHash } = generatePersonalAccessToken();
  const expiresAt = params.expiresInDays
    ? new Date(Date.now() + params.expiresInDays * 24 * 60 * 60 * 1000)
    : null;

  const created = await PersonalAccessTokenModel.create({
    user: params.userId,
    name: params.name,
    prefix,
    tokenHash,
    scopes: params.scopes,
    expiresAt,
  });

  await recordAuditLog({
    actor: params.userId,
    action: "pat.created",
    target: String(created._id),
    ip: params.meta?.ip,
    userAgent: params.meta?.userAgent,
  });

  return {
    rawToken,
    token: toSafePatDto(created),
  };
}

export async function listUserPersonalAccessTokens(
  userId: string
): Promise<SafePatDto[]> {
  const docs = await PersonalAccessTokenModel.find({
    user: userId,
    revokedAt: null,
  })
    .sort({ createdAt: -1 })
    .limit(LIMITS.PAGE_MAX_LIMIT)
    .select("name prefix scopes expiresAt lastUsedAt revokedAt createdAt")
    .lean();

  return docs.map((d) => toSafePatDto(d as never));
}

export async function revokePersonalAccessToken(params: {
  userId: string;
  tokenId: string;
  meta?: SessionMeta;
}): Promise<void> {
  const revoked = await PersonalAccessTokenModel.findOneAndUpdate(
    { _id: params.tokenId, user: params.userId, revokedAt: null },
    { $set: { revokedAt: new Date() } },
    { returnDocument: "after" }
  );

  if (!revoked) {
    throw ApiError.notFound("Personal access token not found", "NOT_FOUND");
  }

  await recordAuditLog({
    actor: params.userId,
    action: "pat.revoked",
    target: String(revoked._id),
    ip: params.meta?.ip,
    userAgent: params.meta?.userAgent,
  });
}
