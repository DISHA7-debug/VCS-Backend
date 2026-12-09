import crypto from "node:crypto";
import { UserModel, type UserDocument } from "../../db/models/User";
import { RefreshTokenModel } from "../../db/models/RefreshToken";
import { ApiError } from "../../utils/apiError";
import { truncateIp } from "../../utils/ip";
import { recordAuditLog } from "../audit/audit.service";
import {
  hashPassword,
  validatePasswordStrength,
  verifyDummyPassword,
  verifyPassword,
} from "./password";
import {
  generateOpaqueToken,
  getRefreshTokenTtlDays,
  hashOpaqueToken,
  signAccessToken,
} from "./tokens";

export interface SafeUserDto {
  id: string;
  username: string;
  emailVerified: boolean;
  role: "user" | "admin";
  avatarUrl?: string;
  bio?: string;
  counts: {
    followers: number;
    following: number;
    repos: number;
  };
  createdAt?: Date;
}

export function toSafeUserDto(user: UserDocument): SafeUserDto {
  return {
    id: String(user._id),
    username: user.username,
    emailVerified: user.emailVerified,
    role: user.role,
    ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}),
    ...(user.bio ? { bio: user.bio } : {}),
    counts: {
      followers: user.counts?.followers ?? 0,
      following: user.counts?.following ?? 0,
      repos: user.counts?.repos ?? 0,
    },
    createdAt: user.createdAt,
  };
}

export interface SessionMeta {
  userAgent?: string;
  ip?: string;
}

async function issueRefreshToken(params: {
  userId: string;
  familyId: string;
  meta: SessionMeta;
}): Promise<{ rawToken: string; tokenHash: string }> {
  const rawToken = generateOpaqueToken();
  const tokenHash = hashOpaqueToken(rawToken);
  const ttlDays = getRefreshTokenTtlDays();
  const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000);

  await RefreshTokenModel.create({
    user: params.userId,
    familyId: params.familyId,
    tokenHash,
    expiresAt,
    userAgent: (params.meta.userAgent || "").slice(0, 256),
    ip: truncateIp(params.meta.ip),
  });

  return { rawToken, tokenHash };
}

export type RegisterResult =
  | {
      neutral: true;
      message: string;
    }
  | {
      neutral: false;
      user: SafeUserDto;
      accessToken: string;
      rawRefreshToken: string;
    };

export async function registerUser(
  input: { username: string; email: string; password: string },
  meta: SessionMeta = {}
): Promise<RegisterResult> {
  validatePasswordStrength(input.password);

  const normalizedUsername = input.username.trim().toLowerCase();
  const normalizedEmail = input.email.trim().toLowerCase();

  const existingByEmail = await UserModel.findOne({ email: normalizedEmail });
  if (existingByEmail) {
    await verifyDummyPassword(input.password);
    return {
      neutral: true,
      message: "Check your email for verification instructions.",
    };
  }

  const existingByUsername = await UserModel.findOne({
    username: normalizedUsername,
  });
  if (existingByUsername) {
    throw ApiError.conflict("Username is already taken", "USERNAME_TAKEN");
  }

  const passwordHash = await hashPassword(input.password);
  const user = await UserModel.create({
    username: normalizedUsername,
    email: normalizedEmail,
    emailVerified: false,
    passwordHash,
    role: "user",
  });

  const familyId = crypto.randomUUID();
  const accessToken = signAccessToken({
    userId: String(user._id),
    role: user.role,
    tokenVersion: user.tokenVersion,
  });
  const { rawToken } = await issueRefreshToken({
    userId: String(user._id),
    familyId,
    meta,
  });

  await recordAuditLog({
    actor: String(user._id),
    action: "auth.register",
    target: String(user._id),
    ip: meta.ip,
    userAgent: meta.userAgent,
  });

  return {
    neutral: false,
    user: toSafeUserDto(user),
    accessToken,
    rawRefreshToken: rawToken,
  };
}

export async function loginUser(
  input: { email: string; password: string },
  meta: SessionMeta = {}
): Promise<{
  user: SafeUserDto;
  accessToken: string;
  rawRefreshToken: string;
}> {
  const normalizedEmail = input.email.trim().toLowerCase();
  const user = await UserModel.findOne({ email: normalizedEmail }).select(
    "+passwordHash"
  );

  if (!user || !user.passwordHash) {
    await verifyDummyPassword(input.password);
    await recordAuditLog({
      actor: null,
      action: "auth.login.failure",
      target: "unknown",
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    throw ApiError.unauthorized("Invalid email or password", "INVALID_CREDENTIALS");
  }

  const matches = await verifyPassword(user.passwordHash, input.password);
  if (!matches) {
    await recordAuditLog({
      actor: String(user._id),
      action: "auth.login.failure",
      target: String(user._id),
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    throw ApiError.unauthorized("Invalid email or password", "INVALID_CREDENTIALS");
  }

  const familyId = crypto.randomUUID();
  const accessToken = signAccessToken({
    userId: String(user._id),
    role: user.role,
    tokenVersion: user.tokenVersion,
  });
  const { rawToken } = await issueRefreshToken({
    userId: String(user._id),
    familyId,
    meta,
  });

  await recordAuditLog({
    actor: String(user._id),
    action: "auth.login.success",
    target: String(user._id),
    ip: meta.ip,
    userAgent: meta.userAgent,
  });

  return {
    user: toSafeUserDto(user),
    accessToken,
    rawRefreshToken: rawToken,
  };
}

export async function refreshSession(
  rawRefreshToken: string | undefined,
  meta: SessionMeta = {}
): Promise<{
  accessToken: string;
  rawRefreshToken: string;
  user: SafeUserDto;
}> {
  if (!rawRefreshToken) {
    throw ApiError.unauthorized("Refresh token missing", "INVALID_REFRESH_TOKEN");
  }

  const tokenHash = hashOpaqueToken(rawRefreshToken);
  const existing = await RefreshTokenModel.findOne({ tokenHash });

  if (
    !existing ||
    existing.revokedAt !== null ||
    existing.expiresAt.getTime() <= Date.now()
  ) {
    throw ApiError.unauthorized(
      "Invalid or expired refresh token",
      "INVALID_REFRESH_TOKEN"
    );
  }

  if (existing.replacedBy) {
    await RefreshTokenModel.updateMany(
      { familyId: existing.familyId, revokedAt: null },
      { $set: { revokedAt: new Date() } }
    );
    await recordAuditLog({
      actor: String(existing.user),
      action: "auth.refresh.reuse_detected",
      target: existing.familyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    throw ApiError.unauthorized(
      "Refresh token reuse detected",
      "REFRESH_REUSE_DETECTED"
    );
  }

  const user = await UserModel.findById(existing.user);
  if (!user) {
    throw ApiError.unauthorized("Invalid refresh session", "INVALID_REFRESH_TOKEN");
  }

  const nextRawToken = generateOpaqueToken();
  const nextTokenHash = hashOpaqueToken(nextRawToken);

  const claimed = await RefreshTokenModel.findOneAndUpdate(
    { _id: existing._id, replacedBy: null, revokedAt: null },
    { $set: { replacedBy: nextTokenHash } }
  );

  if (!claimed) {
    await RefreshTokenModel.updateMany(
      { familyId: existing.familyId, revokedAt: null },
      { $set: { revokedAt: new Date() } }
    );
    await recordAuditLog({
      actor: String(existing.user),
      action: "auth.refresh.reuse_detected",
      target: existing.familyId,
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
    throw ApiError.unauthorized(
      "Refresh token reuse detected",
      "REFRESH_REUSE_DETECTED"
    );
  }

  const ttlDays = getRefreshTokenTtlDays();
  await RefreshTokenModel.create({
    user: user._id,
    familyId: existing.familyId,
    tokenHash: nextTokenHash,
    expiresAt: new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000),
    userAgent: (meta.userAgent || "").slice(0, 256),
    ip: truncateIp(meta.ip),
  });

  const accessToken = signAccessToken({
    userId: String(user._id),
    role: user.role,
    tokenVersion: user.tokenVersion,
  });

  return {
    accessToken,
    rawRefreshToken: nextRawToken,
    user: toSafeUserDto(user),
  };
}

export async function logoutSession(
  rawRefreshToken?: string,
  meta: SessionMeta = {}
): Promise<void> {
  if (!rawRefreshToken) return;
  const tokenHash = hashOpaqueToken(rawRefreshToken);
  const existing = await RefreshTokenModel.findOne({ tokenHash });
  if (!existing) return;

  await RefreshTokenModel.updateMany(
    { familyId: existing.familyId, revokedAt: null },
    { $set: { revokedAt: new Date() } }
  );

  await recordAuditLog({
    actor: String(existing.user),
    action: "auth.logout",
    target: existing.familyId,
    ip: meta.ip,
    userAgent: meta.userAgent,
  });
}

export async function revokeAllUserSessions(
  userId: string,
  action: "auth.logout_all" | "auth.password_reset",
  meta: SessionMeta = {}
): Promise<void> {
  await UserModel.findByIdAndUpdate(userId, { $inc: { tokenVersion: 1 } });
  await RefreshTokenModel.updateMany(
    { user: userId, revokedAt: null },
    { $set: { revokedAt: new Date() } }
  );
  await recordAuditLog({
    actor: userId,
    action,
    target: userId,
    ip: meta.ip,
    userAgent: meta.userAgent,
  });
}

export async function logoutAllSessions(params: {
  userId?: string;
  rawRefreshToken?: string;
  meta?: SessionMeta;
}): Promise<void> {
  let targetUserId = params.userId;

  if (!targetUserId && params.rawRefreshToken) {
    const tokenHash = hashOpaqueToken(params.rawRefreshToken);
    const existing = await RefreshTokenModel.findOne({ tokenHash });
    if (existing) {
      targetUserId = String(existing.user);
    }
  }

  if (!targetUserId) {
    throw ApiError.unauthorized("Authentication required", "UNAUTHORIZED");
  }

  await revokeAllUserSessions(targetUserId, "auth.logout_all", params.meta);
}

export interface SessionInfoDto {
  familyId: string;
  ip: string;
  userAgent: string;
  createdAt?: Date;
  expiresAt: Date;
}

export async function listUserSessions(userId: string): Promise<SessionInfoDto[]> {
  const now = new Date();
  const rows = await RefreshTokenModel.find({
    user: userId,
    revokedAt: null,
    replacedBy: null,
    expiresAt: { $gt: now },
  })
    .sort({ createdAt: -1 })
    .select("familyId ip userAgent createdAt expiresAt")
    .lean<
      Array<{
        familyId: string;
        ip: string;
        userAgent: string;
        createdAt?: Date;
        expiresAt: Date;
      }>
    >();

  return rows.map((row) => ({
    familyId: row.familyId,
    ip: row.ip,
    userAgent: row.userAgent,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
  }));
}

export async function revokeUserSession(
  userId: string,
  familyId: string,
  meta: SessionMeta = {}
): Promise<void> {
  const result = await RefreshTokenModel.updateMany(
    { user: userId, familyId, revokedAt: null },
    { $set: { revokedAt: new Date() } }
  );

  if (result.matchedCount === 0) {
    throw ApiError.notFound("Session not found", "NOT_FOUND");
  }

  await recordAuditLog({
    actor: userId,
    action: "auth.session.revoked",
    target: familyId,
    ip: meta.ip,
    userAgent: meta.userAgent,
  });
}
