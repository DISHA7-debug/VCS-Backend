import { DefaultAzureCredential, type TokenCredential } from "@azure/identity";
import {
  BlobSASPermissions,
  BlobServiceClient,
  SASProtocol,
  StorageSharedKeyCredential,
  generateBlobSASQueryParameters,
  type ContainerClient,
  type UserDelegationKey,
} from "@azure/storage-blob";
import { LIMITS } from "../../config/constants";
import {
  assertValidBlobKey,
  assertValidListPrefix,
  assertValidRepoObjectsPrefix,
  resolvePresignedExpiry,
  type PresignedGetOptions,
  type PresignedPutOptions,
  type RequiredPutHeadersOptions,
  type StorageObjectHead,
  type StorageObjectSummary,
  type StorageProvider,
} from "./StorageProvider";

const CONTAINER_NAME_REGEX = /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/;
const ACCOUNT_NAME_REGEX = /^[a-z0-9]{3,24}$/;
const LOCAL_EMULATOR_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "azurite"]);
const MAX_AZURE_SAS_TTL_SECONDS = 300;
const DELEGATION_KEY_TTL_MS = 60 * 60 * 1000;
const DELEGATION_KEY_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const DELETE_CONCURRENCY = 20;

export interface AzureBlobStorageConfig {
  containerName: string;
  accountName?: string;
  connectionString?: string;
  endpoint?: string;
}

export interface AzureBlobStorageDeps {
  serviceClient?: BlobServiceClient;
  credential?: TokenCredential;
  sharedKeyCredential?: StorageSharedKeyCredential;
  generateSas?: typeof generateBlobSASQueryParameters;
  isProduction?: boolean;
}

function isNotFoundAzureError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { statusCode?: number; code?: string; name?: string };
  return (
    e.statusCode === 404 ||
    e.code === "BlobNotFound" ||
    e.code === "ContainerNotFound" ||
    (e.name === "RestError" && e.statusCode === 404)
  );
}

function isPermissionDeniedAzureError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { statusCode?: number; code?: string };
  return e.statusCode === 403 || e.code === "AuthorizationPermissionMismatch";
}

function assertValidContainerName(containerName: string): string {
  const normalized = containerName.trim();
  if (!CONTAINER_NAME_REGEX.test(normalized)) {
    throw new Error(
      `Invalid AZURE_STORAGE_CONTAINER '${containerName}': must be 3-63 lowercase letters, numbers, or hyphens`
    );
  }
  return normalized;
}

function isLocalConnectionString(connectionString: string, parsedUrl: string): boolean {
  if (/useDevelopmentStorage\s*=\s*true/i.test(connectionString)) {
    return true;
  }
  try {
    const host = new URL(parsedUrl).hostname.toLowerCase();
    return LOCAL_EMULATOR_HOSTS.has(host);
  } catch {
    return false;
  }
}

export function buildAzureBlobServiceUrl(accountName: string, endpoint?: string): string {
  const custom = endpoint?.trim();
  if (custom) {
    return custom.replace(/\/+$/, "");
  }
  const normalized = accountName.trim().toLowerCase();
  if (!ACCOUNT_NAME_REGEX.test(normalized)) {
    throw new Error(
      `Invalid AZURE_STORAGE_ACCOUNT_NAME '${accountName}': must be 3-24 lowercase letters or numbers`
    );
  }
  return `https://${normalized}.blob.core.windows.net`;
}

/**
 * Azure Blob Storage backend behind the provider-neutral StorageProvider interface.
 *
 * Production mode authenticates with Managed Identity / DefaultAzureCredential and signs
 * short-lived User Delegation SAS tokens (<= 300s, single-blob scoped, zero account keys).
 * Connection-string Shared Key signing is allowed only for local Azurite emulator dev/testing.
 *
 * Note on integrity and length enforcement:
 * Per Microsoft Learn Azure Blob Storage REST docs, Put Blob supports only Content-MD5 or
 * x-ms-content-crc64 (not payload SHA-256 checksums), and Azure SAS tokens do not support
 * enforcing a Content-Length cap in the signature itself. Therefore `enforcesUploadChecksumOnPut`
 * is `false` and `finalizePush` enforces exact length + streams newly uploaded blobs back to
 * verify SHA-256, deleting mismatches and releasing quota.
 */
export class AzureBlobStorageProvider implements StorageProvider {
  public readonly enforcesUploadChecksumOnPut = false;
  public readonly maxPresignedUrlTtlSeconds = MAX_AZURE_SAS_TTL_SECONDS;
  public readonly containerName: string;
  public readonly accountName: string;
  public readonly authMode: "user-delegation" | "shared-key-local";

  private readonly serviceClient: BlobServiceClient;
  private readonly containerClient: ContainerClient;
  private readonly sharedKeyCredential?: StorageSharedKeyCredential;
  private readonly generateSas: typeof generateBlobSASQueryParameters;

  private ensureContainerPromise: Promise<void> | null = null;
  private cachedDelegationKey: UserDelegationKey | null = null;
  private pendingDelegationKeyPromise: Promise<UserDelegationKey> | null = null;

  constructor(config: AzureBlobStorageConfig, deps: AzureBlobStorageDeps = {}) {
    this.containerName = assertValidContainerName(config.containerName);
    this.generateSas = deps.generateSas ?? generateBlobSASQueryParameters;

    const isProd =
      deps.isProduction ?? (process.env.NODE_ENV || "development").toLowerCase() === "production";
    const connStr = config.connectionString?.trim();

    if (deps.serviceClient) {
      this.serviceClient = deps.serviceClient;
      this.accountName = config.accountName?.trim().toLowerCase() || deps.serviceClient.accountName;
      if (deps.sharedKeyCredential) {
        if (isProd) {
          throw new Error(
            "Azure connection-string / SharedKey mode is disallowed in production; use Managed Identity / DefaultAzureCredential"
          );
        }
        this.sharedKeyCredential = deps.sharedKeyCredential;
        this.authMode = "shared-key-local";
      } else {
        this.authMode = "user-delegation";
      }
    } else if (connStr) {
      if (isProd) {
        throw new Error(
          "AZURE_STORAGE_CONNECTION_STRING is disallowed in production; use AZURE_STORAGE_ACCOUNT_NAME with Managed Identity / DefaultAzureCredential"
        );
      }
      const client = BlobServiceClient.fromConnectionString(connStr);
      if (!isLocalConnectionString(connStr, client.url)) {
        throw new Error(
          "Connection-string mode is restricted to local Azurite hosts (localhost / 127.0.0.1 / azurite)"
        );
      }
      const cred = deps.sharedKeyCredential ?? client.credential;
      if (!(cred instanceof StorageSharedKeyCredential)) {
        throw new Error("Azurite connection string must yield a StorageSharedKeyCredential");
      }
      this.serviceClient = client;
      this.accountName = client.accountName;
      this.sharedKeyCredential = cred;
      this.authMode = "shared-key-local";
    } else {
      const account = config.accountName?.trim().toLowerCase();
      if (!account) {
        throw new Error(
          "AZURE_STORAGE_ACCOUNT_NAME is required when AZURE_STORAGE_CONNECTION_STRING is unset"
        );
      }
      const serviceUrl = buildAzureBlobServiceUrl(account, config.endpoint);
      const credential = deps.credential ?? new DefaultAzureCredential();
      this.serviceClient = new BlobServiceClient(serviceUrl, credential);
      this.accountName = account;
      this.authMode = "user-delegation";
    }

    this.containerClient = this.serviceClient.getContainerClient(this.containerName);
  }

  getRequiredPutHeaders(options: RequiredPutHeadersOptions = {}): Record<string, string> {
    return {
      "Content-Type": options.contentType || "application/octet-stream",
      "x-ms-blob-type": "BlockBlob",
    };
  }

  private async ensurePrivateContainer(): Promise<void> {
    if (!this.ensureContainerPromise) {
      this.ensureContainerPromise = (async () => {
        try {
          if (await this.containerClient.exists()) {
            return;
          }
          // Omit `access` so container always stays Private (zero anonymous read/list access).
          await this.containerClient.createIfNotExists();
        } catch (err) {
          // If RBAC grants Storage Blob Data Contributor at container scope (without
          // Microsoft.Storage/.../containers/write), exists() confirms it is ready.
          if (isPermissionDeniedAzureError(err)) {
            const exists = await this.containerClient.exists().catch(() => false);
            if (exists) return;
          }
          this.ensureContainerPromise = null;
          throw err;
        }
      })();
    }
    return this.ensureContainerPromise;
  }

  private async getUserDelegationKey(requiredExpiresOn: Date): Promise<UserDelegationKey> {
    const now = Date.now();
    const minValidUntil = Math.max(
      requiredExpiresOn.getTime() + 30_000,
      now + DELEGATION_KEY_REFRESH_BUFFER_MS
    );

    if (
      this.cachedDelegationKey &&
      this.cachedDelegationKey.signedExpiresOn.getTime() >= minValidUntil
    ) {
      return this.cachedDelegationKey;
    }

    if (!this.pendingDelegationKeyPromise) {
      const startsOn = new Date(now - 60_000);
      const expiresOn = new Date(Math.max(now + DELEGATION_KEY_TTL_MS, minValidUntil));
      this.pendingDelegationKeyPromise = this.serviceClient
        .getUserDelegationKey(startsOn, expiresOn)
        .then((key) => {
          this.cachedDelegationKey = key;
          return key;
        })
        .finally(() => {
          this.pendingDelegationKeyPromise = null;
        });
    }

    return this.pendingDelegationKeyPromise;
  }

  private resolveProtocol(): SASProtocol {
    return this.containerClient.url.toLowerCase().startsWith("https://")
      ? SASProtocol.Https
      : SASProtocol.HttpsAndHttp;
  }

  async put(
    key: string,
    body: Buffer | Uint8Array | string,
    contentType = "application/octet-stream"
  ): Promise<void> {
    const validKey = assertValidBlobKey(key);
    const buffer = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
    if (buffer.byteLength > LIMITS.MAX_FILE_SIZE_BYTES) {
      throw new Error(
        `Blob payload (${buffer.byteLength} bytes) exceeds max file size (${LIMITS.MAX_FILE_SIZE_BYTES} bytes)`
      );
    }

    await this.ensurePrivateContainer();
    const blobClient = this.containerClient.getBlockBlobClient(validKey);
    await blobClient.uploadData(buffer, {
      blobHTTPHeaders: { blobContentType: contentType },
    });
  }

  async get(key: string): Promise<Buffer | null> {
    const validKey = assertValidBlobKey(key);
    await this.ensurePrivateContainer();
    const blobClient = this.containerClient.getBlockBlobClient(validKey);

    try {
      const props = await blobClient.getProperties();
      const size = props.contentLength ?? 0;
      if (size > LIMITS.MAX_FILE_SIZE_BYTES) {
        throw new Error(
          `Blob ${validKey} exceeds max file size (${LIMITS.MAX_FILE_SIZE_BYTES} bytes)`
        );
      }
      if (size === 0) {
        return Buffer.alloc(0);
      }
      return await blobClient.downloadToBuffer(0, size);
    } catch (err) {
      if (isNotFoundAzureError(err)) {
        return null;
      }
      throw err;
    }
  }

  async getStream(key: string): Promise<NodeJS.ReadableStream | null> {
    const validKey = assertValidBlobKey(key);
    await this.ensurePrivateContainer();
    const blobClient = this.containerClient.getBlockBlobClient(validKey);

    try {
      const res = await blobClient.download(0);
      if ((res.contentLength ?? 0) > LIMITS.MAX_FILE_SIZE_BYTES) {
        (res.readableStreamBody as { destroy?: () => void } | undefined)?.destroy?.();
        throw new Error(
          `Blob ${validKey} exceeds max file size (${LIMITS.MAX_FILE_SIZE_BYTES} bytes)`
        );
      }
      return res.readableStreamBody ?? null;
    } catch (err) {
      if (isNotFoundAzureError(err)) {
        return null;
      }
      throw err;
    }
  }

  async head(key: string): Promise<StorageObjectHead | null> {
    const validKey = assertValidBlobKey(key);
    await this.ensurePrivateContainer();
    const blobClient = this.containerClient.getBlockBlobClient(validKey);

    try {
      const props = await blobClient.getProperties();
      return {
        sizeBytes: props.contentLength ?? 0,
        ...(props.contentType ? { contentType: props.contentType } : {}),
        ...(props.etag ? { etag: props.etag } : {}),
      };
    } catch (err) {
      if (isNotFoundAzureError(err)) {
        return null;
      }
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    const validKey = assertValidBlobKey(key);
    await this.ensurePrivateContainer();
    const blobClient = this.containerClient.getBlockBlobClient(validKey);
    await blobClient.deleteIfExists();
  }

  async listObjects(prefix: string): Promise<StorageObjectSummary[]> {
    const validPrefix = assertValidListPrefix(prefix);
    await this.ensurePrivateContainer();

    const items: StorageObjectSummary[] = [];
    for await (const blob of this.containerClient.listBlobsFlat({ prefix: validPrefix })) {
      if (blob.name) {
        items.push({
          key: blob.name,
          sizeBytes: blob.properties.contentLength ?? 0,
          ...(blob.properties.lastModified ? { lastModified: blob.properties.lastModified } : {}),
        });
      }
    }
    return items;
  }

  async listKeys(prefix: string): Promise<string[]> {
    assertValidRepoObjectsPrefix(prefix);
    const objects = await this.listObjects(prefix);
    return objects.map((o) => o.key);
  }

  async deletePrefix(prefix: string): Promise<number> {
    const validPrefix = assertValidRepoObjectsPrefix(prefix);
    const keys = await this.listKeys(validPrefix);
    let deletedCount = 0;

    for (let i = 0; i < keys.length; i += DELETE_CONCURRENCY) {
      const batch = keys.slice(i, i + DELETE_CONCURRENCY);
      const results = await Promise.all(
        batch.map(async (key) => {
          const res = await this.containerClient.getBlockBlobClient(key).deleteIfExists();
          return res.succeeded ? 1 : 0;
        })
      );
      deletedCount += results.reduce<number>((sum, n) => sum + n, 0);
    }

    return deletedCount;
  }

  async getPresignedPutUrl(key: string, options: PresignedPutOptions = {}): Promise<string> {
    const validKey = assertValidBlobKey(key);
    const expiresIn = resolvePresignedExpiry(options.expiresInSeconds, MAX_AZURE_SAS_TTL_SECONDS);

    if (
      options.contentLength !== undefined &&
      (!Number.isInteger(options.contentLength) ||
        options.contentLength < 0 ||
        options.contentLength > LIMITS.MAX_FILE_SIZE_BYTES)
    ) {
      throw new Error(
        `contentLength must be an integer between 0 and ${LIMITS.MAX_FILE_SIZE_BYTES}`
      );
    }

    await this.ensurePrivateContainer();
    const blobClient = this.containerClient.getBlockBlobClient(validKey);
    const expiresOn = new Date(Date.now() + expiresIn * 1000);
    const sasOptions = {
      containerName: this.containerName,
      blobName: validKey,
      permissions: BlobSASPermissions.parse("w"),
      expiresOn,
      protocol: this.resolveProtocol(),
      ...(options.contentType ? { contentType: options.contentType } : {}),
    };

    const sas = this.sharedKeyCredential
      ? this.generateSas(sasOptions, this.sharedKeyCredential).toString()
      : this.generateSas(
          sasOptions,
          await this.getUserDelegationKey(expiresOn),
          this.accountName
        ).toString();

    return `${blobClient.url}?${sas}`;
  }

  async getPresignedGetUrl(key: string, options: PresignedGetOptions = {}): Promise<string> {
    const validKey = assertValidBlobKey(key);
    const expiresIn = resolvePresignedExpiry(options.expiresInSeconds, MAX_AZURE_SAS_TTL_SECONDS);

    await this.ensurePrivateContainer();
    const blobClient = this.containerClient.getBlockBlobClient(validKey);
    const expiresOn = new Date(Date.now() + expiresIn * 1000);
    const sasOptions = {
      containerName: this.containerName,
      blobName: validKey,
      permissions: BlobSASPermissions.parse("r"),
      expiresOn,
      protocol: this.resolveProtocol(),
      ...(options.responseContentDisposition
        ? { contentDisposition: options.responseContentDisposition }
        : {}),
      ...(options.responseContentType ? { contentType: options.responseContentType } : {}),
    };

    const sas = this.sharedKeyCredential
      ? this.generateSas(sasOptions, this.sharedKeyCredential).toString()
      : this.generateSas(
          sasOptions,
          await this.getUserDelegationKey(expiresOn),
          this.accountName
        ).toString();

    return `${blobClient.url}?${sas}`;
  }
}
