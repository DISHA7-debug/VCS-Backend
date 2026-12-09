import crypto from "node:crypto";
import { describe, it, expect, beforeAll } from "vitest";
import {
  CreateBucketCommand,
  HeadBucketCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  S3StorageProvider,
  buildBlobObjectKey,
} from "../src/services/storage";

const MINIO_ENDPOINT = process.env.S3_ENDPOINT || "http://127.0.0.1:9000";
const MINIO_REGION = process.env.S3_REGION || "us-east-1";
const MINIO_BUCKET = process.env.S3_BUCKET || "reposphere-local";
const MINIO_ACCESS_KEY = process.env.AWS_ACCESS_KEY_ID || "minioadmin";
const MINIO_SECRET_KEY = process.env.AWS_SECRET_ACCESS_KEY || "minioadmin";

describe("Task 1.10 (Integration): S3StorageProvider against MinIO", () => {
  const provider = new S3StorageProvider({
    bucket: MINIO_BUCKET,
    region: MINIO_REGION,
    endpoint: MINIO_ENDPOINT,
    accessKeyId: MINIO_ACCESS_KEY,
    secretAccessKey: MINIO_SECRET_KEY,
  });

  beforeAll(async () => {
    const adminClient = new S3Client({
      region: MINIO_REGION,
      endpoint: MINIO_ENDPOINT,
      forcePathStyle: true,
      credentials: {
        accessKeyId: MINIO_ACCESS_KEY,
        secretAccessKey: MINIO_SECRET_KEY,
      },
    });

    try {
      await adminClient.send(new HeadBucketCommand({ Bucket: MINIO_BUCKET }));
    } catch {
      try {
        await adminClient.send(new CreateBucketCommand({ Bucket: MINIO_BUCKET }));
      } catch (err: unknown) {
        const code = (err as { Code?: string; name?: string })?.Code ?? (err as { name?: string })?.name;
        if (code !== "BucketAlreadyOwnedByYou" && code !== "BucketAlreadyExists") {
          throw err;
        }
      }
    }
  });

  it("uploads via presigned PUT, heads metadata, downloads via presigned GET, and deletes cleanly", async () => {
    const payload = Buffer.from(
      `RepoSphere MinIO integration payload ${crypto.randomUUID()}`
    );
    const hash = crypto.createHash("sha256").update(payload).digest("hex");
    const repoId = "650000000000000000000099";
    const key = buildBlobObjectKey(repoId, hash);

    expect(key).toBe(`repos/${repoId}/objects/${hash}`);

    // Confirm initially absent
    expect(await provider.head(key)).toBeNull();

    // Presigned PUT with default <= 600s expiry
    const putUrl = await provider.getPresignedPutUrl(key, {
      contentType: "application/octet-stream",
    });
    const parsedPut = new URL(putUrl);
    expect(parsedPut.pathname).toBe(`/${MINIO_BUCKET}/repos/${repoId}/objects/${hash}`);
    expect(Number(parsedPut.searchParams.get("X-Amz-Expires"))).toBeLessThanOrEqual(600);
    expect(Number(parsedPut.searchParams.get("X-Amz-Expires"))).toBe(600);

    const putRes = await fetch(putUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: payload,
    });
    expect(putRes.ok).toBe(true);

    const headMeta = await provider.head(key);
    expect(headMeta).not.toBeNull();
    expect(headMeta?.sizeBytes).toBe(payload.byteLength);

    // Presigned GET with custom <= 600s expiry
    const getUrl = await provider.getPresignedGetUrl(key, { expiresInSeconds: 300 });
    const parsedGet = new URL(getUrl);
    expect(Number(parsedGet.searchParams.get("X-Amz-Expires"))).toBe(300);

    const getRes = await fetch(getUrl);
    expect(getRes.ok).toBe(true);
    const downloaded = Buffer.from(await getRes.arrayBuffer());
    expect(downloaded.equals(payload)).toBe(true);

    // Delete & verify gone
    await provider.delete(key);
    expect(await provider.head(key)).toBeNull();
  });

  it("enforces signed ContentLength and ChecksumSHA256 on presigned PUT against MinIO", async () => {
    const payload = Buffer.from("signed-put-integrity-payload-2026");
    const hash = crypto.createHash("sha256").update(payload).digest("hex");
    const checksumBase64 = crypto
      .createHash("sha256")
      .update(payload)
      .digest("base64");
    const key = buildBlobObjectKey("6500000000000000000000ac", hash);

    const putUrl = await provider.getPresignedPutUrl(key, {
      contentType: "application/octet-stream",
      contentLength: payload.byteLength,
      checksumSha256Base64: checksumBase64,
    });

    // Wrong length must be rejected (403 SignatureDoesNotMatch)
    const wrongLenRes = await fetch(putUrl, {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "x-amz-checksum-sha256": checksumBase64,
      },
      body: Buffer.concat([payload, Buffer.from("!")]),
    });
    expect(wrongLenRes.status).toBe(403);

    // Same length, wrong bytes must be rejected (400 XAmzContentChecksumMismatch)
    const tampered = Buffer.from(payload);
    tampered[0] = tampered[0]! ^ 0xff;
    const wrongBytesRes = await fetch(putUrl, {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "x-amz-checksum-sha256": checksumBase64,
      },
      body: tampered,
    });
    expect(wrongBytesRes.status).toBe(400);

    // Exact length + exact bytes succeed (200)
    const okRes = await fetch(putUrl, {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        "x-amz-checksum-sha256": checksumBase64,
      },
      body: payload,
    });
    expect(okRes.status).toBe(200);

    await provider.delete(key);
  });

  it("supports direct put, head with checksumSha256, listKeys, and batched deletePrefix", async () => {
    const payload = Buffer.from("direct-put-blob-bytes");
    const hash = crypto.createHash("sha256").update(payload).digest("hex");
    const checksumBase64 = crypto
      .createHash("sha256")
      .update(payload)
      .digest("base64");
    const repoA = "6500000000000000000000ab";
    const repoB = "6500000000000000000000af";
    const keyA = buildBlobObjectKey(repoA, hash);
    const keyB = buildBlobObjectKey(repoB, hash);

    await provider.put(keyA, payload, "text/plain");
    await provider.put(keyB, payload, "text/plain");
    const headRes = await provider.head(keyA);
    expect(headRes?.sizeBytes).toBe(payload.byteLength);
    expect(headRes?.checksumSha256).toBe(checksumBase64);

    const listedA = await provider.listKeys(`repos/${repoA}/objects/`);
    expect(listedA).toEqual([keyA]);

    const deletedCount = await provider.deletePrefix(`repos/${repoA}/objects/`);
    expect(deletedCount).toBe(1);
    expect(await provider.head(keyA)).toBeNull();
    expect(await provider.head(keyB)).not.toBeNull();

    await provider.delete(keyB);
    expect(await provider.head(keyB)).toBeNull();
  });
});
