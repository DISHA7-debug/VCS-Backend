import crypto from "node:crypto";
import { CoreValidationError, validateUsername } from "@reposphere/core";
import { getRefreshRaceWindowMs } from "../../config/env";
import { ActionTokenModel } from "../../db/models/ActionToken";
import { UserModel, type UserDocument } from "../../db/models/User";
import { RefreshTokenModel, type RefreshTokenDocument } from "../../db/models/RefreshToken";
import { getMailSender } from "../../services/mail/MailSender";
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
    storageBytes: number;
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
      storageBytes: user.counts?.storageBytes ?? 0,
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

  let normalizedUsername: string;
  try {
    normalizedUsername = validateUsername(input.username);
  } catch (err) {
    if (err instanceof CoreValidationError) {
      throw ApiError.badRequest(err.code, err.message);
    }
    throw err;
  }
  const normalizedEmail = input.email.trim().toLowerCase();

  const existingByEmail = await UserModel.findOne({ email: normalizedEmail });
  if (existingByEmail) {
    await verifyDummyPassword(input.password);
    await getMailSender().send({
      to: existingByEmail.email,
      subject: "RepoSphere registration attempt with your email",
      text: `Hi ${existingByEmail.username},\n\nSomeone tried to create a new RepoSphere account using this email address. You already have an account — you can sign in or reset your password if needed.\n\nIf this was not you, no action is required.`,
    });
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

  await sendVerificationEmailForUser({
    userId: String(user._id),
    email: user.email,
    username: user.username,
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

async function revokeFamilyOnReuse(
  tokenDoc: Pick<RefreshTokenDocument, "user" | "familyId">,
  meta: SessionMeta
): Promise<never> {
  await RefreshTokenModel.updateMany(
    { familyId: tokenDoc.familyId, revokedAt: null },
    { $set: { revokedAt: new Date() } }
  );
  await recordAuditLog({
    actor: String(tokenDoc.user),
    action: "auth.refresh.reuse_detected",
    target: tokenDoc.familyId,
    ip: meta.ip,
    userAgent: meta.userAgent,
  });
  throw ApiError.unauthorized(
    "Refresh token reuse detected",
    "REFRESH_REUSE_DETECTED"
  );
}

async function handleAlreadyRotatedToken(
  tokenDoc: RefreshTokenDocument,
  meta: SessionMeta
): Promise<never> {
  if (tokenDoc.revokedAt !== null || !tokenDoc.replacedBy) {
    return revokeFamilyOnReuse(tokenDoc, meta);
  }

  const windowMs = getRefreshRaceWindowMs();
  if (windowMs <= 0) {
    return revokeFamilyOnReuse(tokenDoc, meta);
  }

  let replacement = await RefreshTokenModel.findOne({
    tokenHash: tokenDoc.replacedBy,
  });
  if (!replacement) {
    // Allow a brief yield if the concurrent winner just updated `replacedBy` before inserting the child record.
    await new Promise((resolve) => setTimeout(resolve, 15));
    replacement = await RefreshTokenModel.findOne({
      tokenHash: tokenDoc.replacedBy,
    });
  }

  const rotatedAt = tokenDoc.rotatedAt ?? replacement?.createdAt ?? null;
  const elapsedMs = rotatedAt ? Date.now() - rotatedAt.getTime() : Number.POSITIVE_INFINITY;

  const replacementIsUnusedAndActive =
    replacement !== null &&
    replacement.revokedAt === null &&
    replacement.replacedBy === null;

  if (elapsedMs <= windowMs && replacementIsUnusedAndActive) {
    throw ApiError.conflict(
      "Refresh token was concurrently rotated; retry with the updated session cookie",
      "REFRESH_RACE"
    );
  }

  return revokeFamilyOnReuse(tokenDoc, meta);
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
    return handleAlreadyRotatedToken(existing, meta);
  }

  const user = await UserModel.findById(existing.user);
  if (!user) {
    throw ApiError.unauthorized("Invalid refresh session", "INVALID_REFRESH_TOKEN");
  }

  const nextRawToken = generateOpaqueToken();
  const nextTokenHash = hashOpaqueToken(nextRawToken);
  const rotatedAt = new Date();

  const claimed = await RefreshTokenModel.findOneAndUpdate(
    { _id: existing._id, replacedBy: null, revokedAt: null },
    { $set: { replacedBy: nextTokenHash, rotatedAt } }
  );

  if (!claimed) {
    const fresh = await RefreshTokenModel.findById(existing._id);
    if (!fresh) {
      throw ApiError.unauthorized("Invalid refresh session", "INVALID_REFRESH_TOKEN");
    }
    return handleAlreadyRotatedToken(fresh, meta);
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

const EMAIL_VERIFY_TTL_MS = 24 * 60 * 60 * 1000;
const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;

function getAppUrl(): string {
  return (process.env.APP_URL || "http://localhost:5173").replace(/\/+$/, "");
}

async function issueSingleUseActionToken(
  userId: string,
  type: "verify_email" | "reset_password",
  ttlMs: number
): Promise<string> {
  await ActionTokenModel.updateMany(
    { user: userId, type, usedAt: null },
    { $set: { usedAt: new Date() } }
  );

  const rawToken = generateOpaqueToken();
  const tokenHash = hashOpaqueToken(rawToken);
  await ActionTokenModel.create({
    user: userId,
    type,
    tokenHash,
    expiresAt: new Date(Date.now() + ttlMs),
    usedAt: null,
  });

  return rawToken;
}

async function consumeActionToken(
  rawToken: string,
  type: "verify_email" | "reset_password"
) {
  const tokenHash = hashOpaqueToken(rawToken);
  const now = new Date();
  const claimed = await ActionTokenModel.findOneAndUpdate(
    {
      tokenHash,
      type,
      usedAt: null,
      expiresAt: { $gt: now },
    },
    { $set: { usedAt: now } }
  );

  if (!claimed) {
    throw ApiError.badRequest(
      "INVALID_ACTION_TOKEN",
      type === "verify_email"
        ? "Invalid or expired verification token"
        : "Invalid or expired reset token"
    );
  }
  return claimed;
}

export async function sendVerificationEmailForUser(params: {
  userId: string;
  email: string;
  username: string;
}): Promise<void> {
  const rawToken = await issueSingleUseActionToken(
    params.userId,
    "verify_email",
    EMAIL_VERIFY_TTL_MS
  );
  const link = `${getAppUrl()}/verify-email?token=${encodeURIComponent(rawToken)}`;

  await getMailSender().send({
    to: params.email,
    subject: "Verify your RepoSphere email address",
    text: `Hi ${params.username},\n\nVerify your email address by visiting:\n${link}\n\nThis link expires in 24 hours.`,
  });
}

export async function verifyEmailToken(
  rawToken: string,
  meta: SessionMeta = {}
): Promise<void> {
  const claimed = await consumeActionToken(rawToken, "verify_email");
  await UserModel.findByIdAndUpdate(claimed.user, {
    $set: { emailVerified: true },
  });

  await recordAuditLog({
    actor: String(claimed.user),
    action: "auth.email_verified",
    target: String(claimed.user),
    ip: meta.ip,
    userAgent: meta.userAgent,
  });
}

export async function resendVerificationEmail(params: {
  userId?: string;
  email?: string;
}): Promise<void> {
  const user = params.userId
    ? await UserModel.findById(params.userId)
    : params.email
      ? await UserModel.findOne({ email: params.email.trim().toLowerCase() })
      : null;

  if (!user || user.emailVerified) {
    return;
  }

  await sendVerificationEmailForUser({
    userId: String(user._id),
    email: user.email,
    username: user.username,
  });
}

export async function requestPasswordReset(
  email: string,
  meta: SessionMeta = {}
): Promise<void> {
  const normalizedEmail = email.trim().toLowerCase();
  const user = await UserModel.findOne({ email: normalizedEmail });
  if (!user) {
    return;
  }

  const rawToken = await issueSingleUseActionToken(
    String(user._id),
    "reset_password",
    PASSWORD_RESET_TTL_MS
  );
  const link = `${getAppUrl()}/reset-password?token=${encodeURIComponent(rawToken)}`;

  await getMailSender().send({
    to: user.email,
    subject: "Reset your RepoSphere password",
    text: `Reset your password by visiting:\n${link}\n\nThis link expires in 30 minutes and can only be used once.`,
  });

  await recordAuditLog({
    actor: String(user._id),
    action: "auth.password_reset.requested",
    target: String(user._id),
    ip: meta.ip,
    userAgent: meta.userAgent,
  });
}

export async function resetPasswordWithToken(
  input: { token: string; password: string },
  meta: SessionMeta = {}
): Promise<void> {
  validatePasswordStrength(input.password);
  const claimed = await consumeActionToken(input.token, "reset_password");

  const passwordHash = await hashPassword(input.password);
  const user = await UserModel.findByIdAndUpdate(
    claimed.user,
    { $set: { passwordHash } },
    { returnDocument: "after" }
  );

  if (!user) {
    throw ApiError.notFound("User not found", "NOT_FOUND");
  }

  await revokeAllUserSessions(String(user._id), "auth.password_reset", meta);

  await getMailSender().send({
    to: user.email,
    subject: "Your RepoSphere password changed",
    text: `Hi ${user.username},\n\nYour RepoSphere password was just changed. All active sessions have been signed out. If this wasn't you, contact support immediately.`,
  });
}
