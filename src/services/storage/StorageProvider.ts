import mongoose from "mongoose";
import { LIMITS } from "../../config/constants";
import { ApiError } from "../../utils/apiError";

export const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/;
export const OBJECT_ID_HEX_REGEX = /^[a-f0-9]{24}$/i;
export const BLOB_KEY_REGEX = /^repos\/[a-f0-9]{24}\/objects\/[a-f0-9]{64}$/;

export interface StorageObjectHead {
  sizeBytes: number;
  contentType?: string;
  etag?: string;
}

export interface PresignedPutOptions {
  expiresInSeconds?: number;
  contentType?: string;
  contentLength?: number;
  checksumSha256Base64?: string;
}

export interface PresignedGetOptions {
  expiresInSeconds?: number;
}

export interface StorageProvider {
  put(
    key: string,
    body: Buffer | Uint8Array | string,
    contentType?: string
  ): Promise<void>;
  head(key: string): Promise<StorageObjectHead | null>;
  delete(key: string): Promise<void>;
  getPresignedPutUrl(key: string, options?: PresignedPutOptions): Promise<string>;
  getPresignedGetUrl(key: string, options?: PresignedGetOptions): Promise<string>;
}

/**
 * Builds an isolated per-repository S3 key strictly from a validated ObjectId and lowercase SHA-256 hash.
 * Never accepts client-supplied paths or key fragments.
 */
export function buildBlobObjectKey(repoId: string, hash: string): string {
  if (
    typeof repoId !== "string" ||
    !OBJECT_ID_HEX_REGEX.test(repoId) ||
    !mongoose.isValidObjectId(repoId)
  ) {
    throw ApiError.badRequest("INVALID_REPO_ID", "Invalid repository id");
  }
  if (typeof hash !== "string" || !SHA256_HEX_REGEX.test(hash)) {
    throw ApiError.badRequest(
      "INVALID_BLOB_HASH",
      "Blob hash must be a 64-character lowercase SHA-256 hex digest"
    );
  }
  return `repos/${repoId.toLowerCase()}/objects/${hash}`;
}

export function assertValidBlobKey(key: string): string {
  if (typeof key !== "string" || !BLOB_KEY_REGEX.test(key)) {
    throw ApiError.badRequest(
      "INVALID_OBJECT_KEY",
      "Storage object key must match repos/<repoId>/objects/<sha256>"
    );
  }
  return key;
}

export function resolvePresignedExpiry(expiresInSeconds?: number): number {
  if (expiresInSeconds === undefined) {
    return LIMITS.PRESIGNED_URL_TTL_SECONDS;
  }
  if (
    !Number.isInteger(expiresInSeconds) ||
    expiresInSeconds <= 0 ||
    expiresInSeconds > LIMITS.PRESIGNED_URL_TTL_SECONDS
  ) {
    throw ApiError.badRequest(
      "INVALID_PRESIGN_EXPIRY",
      `Presigned URL expiry must be an integer between 1 and ${LIMITS.PRESIGNED_URL_TTL_SECONDS} seconds`
    );
  }
  return expiresInSeconds;
}

export function sha256HexToBase64(hash: string): string {
  if (typeof hash !== "string" || !SHA256_HEX_REGEX.test(hash)) {
    throw ApiError.badRequest(
      "INVALID_BLOB_HASH",
      "Blob hash must be a 64-character lowercase SHA-256 hex digest"
    );
  }
  return Buffer.from(hash, "hex").toString("base64");
}
