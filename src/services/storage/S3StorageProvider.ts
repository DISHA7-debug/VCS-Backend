import crypto from "node:crypto";
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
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

export interface S3StorageConfig {
  bucket: string;
  region: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
}

export type S3CommandLike =
  | PutObjectCommand
  | HeadObjectCommand
  | DeleteObjectCommand
  | DeleteObjectsCommand
  | ListObjectsV2Command
  | GetObjectCommand;

export interface S3ClientLike {
  send(command: S3CommandLike): Promise<unknown>;
}

export type SignUrlFn = (
  client: S3Client,
  command: PutObjectCommand | GetObjectCommand,
  options: { expiresIn: number }
) => Promise<string>;

export interface S3StorageDeps {
  client?: S3ClientLike;
  signUrl?: SignUrlFn;
}

function isNotFoundS3Error(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  return (
    e.name === "NotFound" ||
    e.name === "NoSuchKey" ||
    e.Code === "NoSuchKey" ||
    e.$metadata?.httpStatusCode === 404
  );
}

export function buildS3ClientConfig(config: S3StorageConfig): S3ClientConfig {
  const endpoint = config.endpoint?.trim();
  const hasExplicitCreds = Boolean(config.accessKeyId?.trim() && config.secretAccessKey?.trim());

  return {
    region: config.region,
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
    ...(hasExplicitCreds
      ? {
          credentials: {
            accessKeyId: config.accessKeyId!.trim(),
            secretAccessKey: config.secretAccessKey!.trim(),
          },
        }
      : {}),
  };
}

export class S3StorageProvider implements StorageProvider {
  public readonly enforcesUploadChecksumOnPut = true;
  public readonly bucket: string;
  public readonly clientConfig: S3ClientConfig;
  private readonly client: S3ClientLike;
  private readonly signUrl: SignUrlFn;

  constructor(config: S3StorageConfig, deps: S3StorageDeps = {}) {
    this.bucket = config.bucket;
    this.clientConfig = buildS3ClientConfig(config);
    this.client = deps.client ?? new S3Client(this.clientConfig);
    this.signUrl = deps.signUrl ?? getSignedUrl;
  }

  getRequiredPutHeaders(options: RequiredPutHeadersOptions = {}): Record<string, string> {
    return {
      "Content-Type": options.contentType || "application/octet-stream",
      ...(options.checksumSha256Base64
        ? { "x-amz-checksum-sha256": options.checksumSha256Base64 }
        : {}),
    };
  }

  async put(
    key: string,
    body: Buffer | Uint8Array | string,
    contentType = "application/octet-stream"
  ): Promise<void> {
    const validKey = assertValidBlobKey(key);
    const checksumSha256 = crypto.createHash("sha256").update(body).digest("base64");
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: validKey,
        Body: body,
        ContentType: contentType,
        ChecksumSHA256: checksumSha256,
      })
    );
  }

  async get(key: string): Promise<Buffer | null> {
    const validKey = assertValidBlobKey(key);
    try {
      const response = (await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: validKey,
        })
      )) as {
        Body?: {
          transformToByteArray?: () => Promise<Uint8Array>;
        };
      };

      if (!response.Body?.transformToByteArray) {
        return null;
      }
      const bytes = await response.Body.transformToByteArray();
      return Buffer.from(bytes);
    } catch (err) {
      if (isNotFoundS3Error(err)) {
        return null;
      }
      throw err;
    }
  }

  async head(key: string): Promise<StorageObjectHead | null> {
    const validKey = assertValidBlobKey(key);
    try {
      const response = (await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: validKey,
          ChecksumMode: "ENABLED",
        })
      )) as {
        ContentLength?: number;
        ContentType?: string;
        ETag?: string;
        ChecksumSHA256?: string;
      };

      return {
        sizeBytes: response.ContentLength ?? 0,
        ...(response.ContentType ? { contentType: response.ContentType } : {}),
        ...(response.ETag ? { etag: response.ETag } : {}),
        ...(response.ChecksumSHA256 ? { checksumSha256: response.ChecksumSHA256 } : {}),
      };
    } catch (err) {
      if (isNotFoundS3Error(err)) {
        return null;
      }
      throw err;
    }
  }

  async delete(key: string): Promise<void> {
    const validKey = assertValidBlobKey(key);
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: validKey,
      })
    );
  }

  async listObjects(prefix: string): Promise<StorageObjectSummary[]> {
    const validPrefix = assertValidListPrefix(prefix);
    const items: StorageObjectSummary[] = [];
    let continuationToken: string | undefined;

    do {
      const page = (await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: validPrefix,
          MaxKeys: 1000,
          ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
        })
      )) as {
        Contents?: Array<{ Key?: string; Size?: number; LastModified?: Date }>;
        IsTruncated?: boolean;
        NextContinuationToken?: string;
      };

      for (const obj of page.Contents ?? []) {
        if (obj.Key) {
          items.push({
            key: obj.Key,
            sizeBytes: obj.Size ?? 0,
            ...(obj.LastModified ? { lastModified: obj.LastModified } : {}),
          });
        }
      }
      continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (continuationToken);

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

    for (let i = 0; i < keys.length; i += 1000) {
      const batch = keys.slice(i, i + 1000);
      const res = (await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: {
            Objects: batch.map((Key) => ({ Key })),
            Quiet: true,
          },
        })
      )) as { Errors?: Array<{ Key?: string; Code?: string; Message?: string }> };

      if (res.Errors && res.Errors.length > 0) {
        const first = res.Errors[0]!;
        throw new Error(
          `Failed deleting S3 key ${first.Key ?? "unknown"}: ${first.Message ?? first.Code ?? "UnknownError"}`
        );
      }
      deletedCount += batch.length;
    }

    return deletedCount;
  }

  async getPresignedPutUrl(key: string, options: PresignedPutOptions = {}): Promise<string> {
    const validKey = assertValidBlobKey(key);
    const expiresIn = resolvePresignedExpiry(options.expiresInSeconds);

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

    return this.signUrl(
      this.client as S3Client,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: validKey,
        ...(options.contentType ? { ContentType: options.contentType } : {}),
        ...(options.contentLength !== undefined ? { ContentLength: options.contentLength } : {}),
        ...(options.checksumSha256Base64 ? { ChecksumSHA256: options.checksumSha256Base64 } : {}),
      }),
      { expiresIn }
    );
  }

  async getPresignedGetUrl(key: string, options: PresignedGetOptions = {}): Promise<string> {
    const validKey = assertValidBlobKey(key);
    const expiresIn = resolvePresignedExpiry(options.expiresInSeconds);

    return this.signUrl(
      this.client as S3Client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: validKey,
        ...(options.responseContentDisposition
          ? { ResponseContentDisposition: options.responseContentDisposition }
          : {}),
        ...(options.responseContentType
          ? { ResponseContentType: options.responseContentType }
          : {}),
      }),
      { expiresIn }
    );
  }
}
