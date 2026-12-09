import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import {
  assertValidBlobKey,
  resolvePresignedExpiry,
  type PresignedGetOptions,
  type PresignedPutOptions,
  type StorageObjectHead,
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
  const hasExplicitCreds = Boolean(
    config.accessKeyId?.trim() && config.secretAccessKey?.trim()
  );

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

  async put(
    key: string,
    body: Buffer | Uint8Array | string,
    contentType = "application/octet-stream"
  ): Promise<void> {
    const validKey = assertValidBlobKey(key);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: validKey,
        Body: body,
        ContentType: contentType,
      })
    );
  }

  async head(key: string): Promise<StorageObjectHead | null> {
    const validKey = assertValidBlobKey(key);
    try {
      const response = (await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: validKey,
        })
      )) as {
        ContentLength?: number;
        ContentType?: string;
        ETag?: string;
      };

      return {
        sizeBytes: response.ContentLength ?? 0,
        ...(response.ContentType ? { contentType: response.ContentType } : {}),
        ...(response.ETag ? { etag: response.ETag } : {}),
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

  async getPresignedPutUrl(
    key: string,
    options: PresignedPutOptions = {}
  ): Promise<string> {
    const validKey = assertValidBlobKey(key);
    const expiresIn = resolvePresignedExpiry(options.expiresInSeconds);

    if (
      options.contentLength !== undefined &&
      (!Number.isInteger(options.contentLength) || options.contentLength < 0)
    ) {
      throw new Error("contentLength must be a non-negative integer");
    }

    return this.signUrl(
      this.client as S3Client,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: validKey,
        ...(options.contentType ? { ContentType: options.contentType } : {}),
        ...(options.contentLength !== undefined
          ? { ContentLength: options.contentLength }
          : {}),
        ...(options.checksumSha256Base64
          ? { ChecksumSHA256: options.checksumSha256Base64 }
          : {}),
      }),
      { expiresIn }
    );
  }

  async getPresignedGetUrl(
    key: string,
    options: PresignedGetOptions = {}
  ): Promise<string> {
    const validKey = assertValidBlobKey(key);
    const expiresIn = resolvePresignedExpiry(options.expiresInSeconds);

    return this.signUrl(
      this.client as S3Client,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: validKey,
      }),
      { expiresIn }
    );
  }
}
