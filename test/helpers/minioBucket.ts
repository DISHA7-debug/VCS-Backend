import crypto from "node:crypto";
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";

export interface IsolatedMinioConfig {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export function getTestMinioConfig(): IsolatedMinioConfig {
  return {
    endpoint: process.env.S3_ENDPOINT || "http://127.0.0.1:9000",
    region: process.env.S3_REGION || "us-east-1",
    accessKeyId: process.env.AWS_ACCESS_KEY_ID || "minioadmin",
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || "minioadmin",
  };
}

export function buildIsolatedBucketName(suiteSlug: string): string {
  const safeSlug = suiteSlug.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  return `reposphere-t-${safeSlug}-${crypto.randomUUID().slice(0, 8)}`;
}

function makeAdminClient(config: IsolatedMinioConfig): S3Client {
  return new S3Client({
    region: config.region,
    endpoint: config.endpoint,
    forcePathStyle: true,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
  });
}

export async function ensureTestBucket(
  bucket: string,
  config: IsolatedMinioConfig
): Promise<void> {
  const client = makeAdminClient(config);
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch {
    try {
      await client.send(new CreateBucketCommand({ Bucket: bucket }));
    } catch (err: unknown) {
      const code =
        (err as { Code?: string; name?: string })?.Code ??
        (err as { name?: string })?.name;
      if (code !== "BucketAlreadyOwnedByYou" && code !== "BucketAlreadyExists") {
        throw err;
      }
    }
  }
}

export async function destroyTestBucket(
  bucket: string,
  config: IsolatedMinioConfig
): Promise<void> {
  const client = makeAdminClient(config);
  let continuationToken: string | undefined;

  do {
    const listed = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        ContinuationToken: continuationToken,
      })
    );
    const keys = (listed.Contents ?? [])
      .map((obj) => obj.Key)
      .filter((key): key is string => Boolean(key));

    if (keys.length > 0) {
      await client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: {
            Objects: keys.map((Key) => ({ Key })),
            Quiet: true,
          },
        })
      );
    }

    continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined;
  } while (continuationToken);

  await client.send(new DeleteBucketCommand({ Bucket: bucket })).catch(() => undefined);
}
