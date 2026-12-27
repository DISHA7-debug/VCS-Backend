import { resolveStorageProviderType } from "../../config/env";
import { AzureBlobStorageProvider } from "./AzureBlobStorageProvider";
import { S3StorageProvider } from "./S3StorageProvider";
import type { StorageProvider } from "./StorageProvider";

export {
  AzureBlobStorageProvider,
  buildAzureBlobServiceUrl,
  type AzureBlobStorageConfig,
  type AzureBlobStorageDeps,
} from "./AzureBlobStorageProvider";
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
  type RequiredPutHeadersOptions,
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

export function createStorageProviderFromEnv(
  env: Record<string, string | undefined> = process.env
): StorageProvider {
  const providerType = resolveStorageProviderType(env);

  if (providerType === "azure") {
    return new AzureBlobStorageProvider({
      containerName: env.AZURE_STORAGE_CONTAINER?.trim() || "reposphere-local",
      accountName: env.AZURE_STORAGE_ACCOUNT_NAME,
      connectionString: env.AZURE_STORAGE_CONNECTION_STRING,
      endpoint: env.AZURE_STORAGE_ENDPOINT,
    });
  }

  const bucket = env.S3_BUCKET || "reposphere-local";
  const region = env.S3_REGION || (providerType === "r2" ? "auto" : "us-east-1");
  const endpoint = providerType === "s3" ? undefined : env.S3_ENDPOINT;
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;

  return new S3StorageProvider({
    bucket,
    region,
    endpoint,
    accessKeyId,
    secretAccessKey,
  });
}
