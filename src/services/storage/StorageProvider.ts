import mongoose from "mongoose";
import { LIMITS } from "../../config/constants";
import { ApiError } from "../../utils/apiError";

export const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/;
export const OBJECT_ID_HEX_REGEX = /^[a-f0-9]{24}$/i;
export const BLOB_KEY_REGEX = /^repos\/[a-f0-9]{24}\/objects\/[a-f0-9]{64}$/;
export const REPO_OBJECTS_PREFIX_REGEX = /^repos\/[a-f0-9]{24}\/objects\/$/;

export interface StorageObjectHead {
  sizeBytes: number;
  contentType?: string;
  etag?: string;
  checksumSha256?: string;
}

export interface PresignedPutOptions {
  expiresInSeconds?: number;
  contentType?: string;
  contentLength?: number;
  checksumSha256Base64?: string;
}

export interface PresignedGetOptions {
  expiresInSeconds?: number;
  responseContentDisposition?: string;
  responseContentType?: string;
}

export interface StorageObjectSummary {
  key: string;
  sizeBytes: number;
  lastModified?: Date;
}

export interface RequiredPutHeadersOptions {
  contentType?: string;
  checksumSha256Base64?: string;
}

export interface StorageProvider {
  readonly enforcesUploadChecksumOnPut?: boolean;
  readonly maxPresignedUrlTtlSeconds?: number;
  put(key: string, body: Buffer | Uint8Array | string, contentType?: string): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  getStream?(key: string): Promise<NodeJS.ReadableStream | null>;
  head(key: string): Promise<StorageObjectHead | null>;
  delete(key: string): Promise<void>;
  listKeys(prefix: string): Promise<string[]>;
  listObjects(prefix: string): Promise<StorageObjectSummary[]>;
  deletePrefix(prefix: string): Promise<number>;
  getPresignedPutUrl(key: string, options?: PresignedPutOptions): Promise<string>;
  getPresignedGetUrl(key: string, options?: PresignedGetOptions): Promise<string>;
  getRequiredPutHeaders?(options?: RequiredPutHeadersOptions): Record<string, string>;
}

/**
 * Builds an isolated per-repository S3 key prefix strictly from a validated ObjectId.
 */
export function buildRepoObjectsPrefix(repoId: string): string {
  if (
    typeof repoId !== "string" ||
    !OBJECT_ID_HEX_REGEX.test(repoId) ||
    !mongoose.isValidObjectId(repoId)
  ) {
    throw ApiError.badRequest("INVALID_REPO_ID", "Invalid repository id");
  }
  return `repos/${repoId.toLowerCase()}/objects/`;
}

export function assertValidRepoObjectsPrefix(prefix: string): string {
  if (typeof prefix !== "string" || !REPO_OBJECTS_PREFIX_REGEX.test(prefix)) {
    throw ApiError.badRequest(
      "INVALID_OBJECT_PREFIX",
      "Storage object prefix must match repos/<repoId>/objects/"
    );
  }
  return prefix;
}

export function assertValidListPrefix(prefix: string): string {
  if (prefix === "repos/") {
    return prefix;
  }
  return assertValidRepoObjectsPrefix(prefix);
}

/**
 * Builds an isolated per-repository S3 key strictly from a validated ObjectId and lowercase SHA-256 hash.
 * Never accepts client-supplied paths or key fragments.
 */
export function buildBlobObjectKey(repoId: string, hash: string): string {
  const prefix = buildRepoObjectsPrefix(repoId);
  if (typeof hash !== "string" || !SHA256_HEX_REGEX.test(hash)) {
    throw ApiError.badRequest(
      "INVALID_BLOB_HASH",
      "Blob hash must be a 64-character lowercase SHA-256 hex digest"
    );
  }
  return `${prefix}${hash}`;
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

export function resolvePresignedExpiry(
  expiresInSeconds?: number,
  maxTtlSeconds: number = LIMITS.PRESIGNED_URL_TTL_SECONDS
): number {
  if (expiresInSeconds === undefined) {
    return maxTtlSeconds;
  }
  if (
    !Number.isInteger(expiresInSeconds) ||
    expiresInSeconds <= 0 ||
    expiresInSeconds > maxTtlSeconds
  ) {
    throw ApiError.badRequest(
      "INVALID_PRESIGN_EXPIRY",
      `Presigned URL expiry must be an integer between 1 and ${maxTtlSeconds} seconds`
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
