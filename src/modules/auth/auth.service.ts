import crypto from "node:crypto";
import { UserModel, type UserDocument } from "../../db/models/User";
import { RefreshTokenModel } from "../../db/models/RefreshToken";
import { ApiError } from "../../utils/apiError";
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

function truncateIp(ip?: string): string {
  if (!ip) return "";
  if (ip.includes(":")) {
    return ip.split(":").slice(0, 4).join(":") + "::";
  }
  const parts = ip.split(".");
  return parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}.0` : ip;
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
    throw ApiError.unauthorized("Invalid email or password", "INVALID_CREDENTIALS");
  }

  const matches = await verifyPassword(user.passwordHash, input.password);
  if (!matches) {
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
    throw ApiError.unauthorized(
      "Refresh token reuse detected",
      "REFRESH_REUSE_DETECTED"
    );
  }

  const user = await UserModel.findById(existing.user);
  if (!user) {
    throw ApiError.unauthorized("Invalid refresh session", "INVALID_REFRESH_TOKEN");
  }

  const { rawToken, tokenHash: newHash } = await issueRefreshToken({
    userId: String(user._id),
    familyId: existing.familyId,
    meta,
  });

  existing.replacedBy = newHash;
  await existing.save();

  const accessToken = signAccessToken({
    userId: String(user._id),
    role: user.role,
    tokenVersion: user.tokenVersion,
  });

  return {
    accessToken,
    rawRefreshToken: rawToken,
    user: toSafeUserDto(user),
  };
}

export async function logoutSession(rawRefreshToken?: string): Promise<void> {
  if (!rawRefreshToken) return;
  const tokenHash = hashOpaqueToken(rawRefreshToken);
  const existing = await RefreshTokenModel.findOne({ tokenHash });
  if (!existing) return;

  await RefreshTokenModel.updateMany(
    { familyId: existing.familyId, revokedAt: null },
    { $set: { revokedAt: new Date() } }
  );
}
