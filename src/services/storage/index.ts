import { S3StorageProvider } from "./S3StorageProvider";
import type { StorageProvider } from "./StorageProvider";

export {
  BLOB_KEY_REGEX,
  OBJECT_ID_HEX_REGEX,
  REPO_OBJECTS_PREFIX_REGEX,
  SHA256_HEX_REGEX,
  assertValidBlobKey,
  assertValidRepoObjectsPrefix,
  buildBlobObjectKey,
  buildRepoObjectsPrefix,
  resolvePresignedExpiry,
  sha256HexToBase64,
  type PresignedGetOptions,
  type PresignedPutOptions,
  type StorageObjectHead,
  type StorageObjectSummary,
  type StorageProvider,
} from "./StorageProvider";
export {
  S3StorageProvider,
  buildS3ClientConfig,
  type S3ClientLike,
  type S3StorageConfig,
  type S3StorageDeps,
} from "./S3StorageProvider";

export function createStorageProviderFromEnv(): StorageProvider {
  const bucket = process.env.S3_BUCKET || "reposphere-local";
  const region = process.env.S3_REGION || "us-east-1";
  const endpoint = process.env.S3_ENDPOINT;
  const accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;

  return new S3StorageProvider({
    bucket,
    region,
    endpoint,
    accessKeyId,
    secretAccessKey,
  });
}
