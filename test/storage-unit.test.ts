import { describe, it, expect, vi } from "vitest";
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import {
  S3StorageProvider,
  assertValidBlobKey,
  assertValidRepoObjectsPrefix,
  buildBlobObjectKey,
  buildRepoObjectsPrefix,
  buildS3ClientConfig,
  resolvePresignedExpiry,
  type S3ClientLike,
  type SignUrlFn,
} from "../src/services/storage";

const VALID_REPO_ID = "650000000000000000000001";
const VALID_HASH = "a".repeat(64);

describe("Task 1.10 (Unit): StorageProvider key builder, expiry caps, and S3StorageProvider with mocked SDK", () => {
  it("builds server-side blob keys strictly as repos/<repoId>/objects/<hash> and rejects unsafe inputs", () => {
    const key = buildBlobObjectKey(VALID_REPO_ID, VALID_HASH);
    expect(key).toBe(`repos/${VALID_REPO_ID}/objects/${VALID_HASH}`);
    expect(assertValidBlobKey(key)).toBe(key);

    for (const badRepo of ["../etc", "not-an-objectid", `${VALID_REPO_ID}/..`, ""]) {
      expect(() => buildBlobObjectKey(badRepo, VALID_HASH)).toThrow();
    }

    for (const badHash of [
      "../secret",
      "A".repeat(64),
      "a".repeat(63),
      "g".repeat(64),
      `${VALID_HASH}/extra`,
    ]) {
      expect(() => buildBlobObjectKey(VALID_REPO_ID, badHash)).toThrow();
    }

    for (const arbitraryKey of [
      "arbitrary/client/path.txt",
      `repos/${VALID_REPO_ID}/objects/../secret`,
      `/repos/${VALID_REPO_ID}/objects/${VALID_HASH}`,
      `commits/${VALID_REPO_ID}/file.txt`,
    ]) {
      expect(() => assertValidBlobKey(arbitraryKey)).toThrow();
    }
  });

  it("caps presigned URL expiry at 600 seconds and sets forcePathStyle when endpoint is set", () => {
    expect(resolvePresignedExpiry()).toBe(600);
    expect(resolvePresignedExpiry(600)).toBe(600);
    expect(resolvePresignedExpiry(120)).toBe(120);

    for (const bad of [0, -10, 601, 3600, 1.5]) {
      expect(() => resolvePresignedExpiry(bad)).toThrow();
    }

    const minioConfig = buildS3ClientConfig({
      bucket: "reposphere-local",
      region: "us-east-1",
      endpoint: "http://127.0.0.1:9000",
      accessKeyId: "minioadmin",
      secretAccessKey: "minioadmin",
    });
    expect(minioConfig.forcePathStyle).toBe(true);
    expect(minioConfig.endpoint).toBe("http://127.0.0.1:9000");

    const awsIamConfig = buildS3ClientConfig({
      bucket: "reposphere-prod",
      region: "us-east-1",
    });
    expect(awsIamConfig.forcePathStyle).toBeUndefined();
    expect(awsIamConfig.credentials).toBeUndefined();
  });

  it("delegates put, head, delete, presigned PUT and presigned GET to AWS SDK v3 client", async () => {
    const send = vi.fn<S3ClientLike["send"]>();
    const signUrl = vi.fn<SignUrlFn>(
      async (_client, command, opts) =>
        `https://s3.mock/${command.input.Bucket}/${command.input.Key}?X-Amz-Expires=${opts.expiresIn}`
    );

    const provider = new S3StorageProvider(
      { bucket: "unit-bucket", region: "us-east-1", endpoint: "http://127.0.0.1:9000" },
      { client: { send }, signUrl }
    );
    const key = buildBlobObjectKey(VALID_REPO_ID, VALID_HASH);

    // put
    send.mockResolvedValueOnce({});
    await provider.put(key, Buffer.from("hello"));
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(PutObjectCommand);
    expect((send.mock.calls[0]?.[0] as PutObjectCommand).input).toMatchObject({
      Bucket: "unit-bucket",
      Key: key,
    });

    // head (present)
    send.mockResolvedValueOnce({ ContentLength: 5, ContentType: "text/plain", ETag: '"abc"' });
    const headRes = await provider.head(key);
    expect(send.mock.calls[1]?.[0]).toBeInstanceOf(HeadObjectCommand);
    expect(headRes).toEqual({ sizeBytes: 5, contentType: "text/plain", etag: '"abc"' });

    // head (404 -> null)
    const notFoundErr = Object.assign(new Error("Not Found"), {
      name: "NotFound",
      $metadata: { httpStatusCode: 404 },
    });
    send.mockRejectedValueOnce(notFoundErr);
    expect(await provider.head(key)).toBeNull();

    // delete
    send.mockResolvedValueOnce({});
    await provider.delete(key);
    expect(send.mock.calls[3]?.[0]).toBeInstanceOf(DeleteObjectCommand);

    // presigned PUT & GET
    const putUrl = await provider.getPresignedPutUrl(key);
    expect(putUrl).toContain(key);
    expect(putUrl).toContain("X-Amz-Expires=600");
    expect(signUrl.mock.calls[0]?.[1]).toBeInstanceOf(PutObjectCommand);
    expect(signUrl.mock.calls[0]?.[2]).toEqual({ expiresIn: 600 });

    const getUrl = await provider.getPresignedGetUrl(key, { expiresInSeconds: 300 });
    expect(getUrl).toContain(key);
    expect(getUrl).toContain("X-Amz-Expires=300");
    expect(signUrl.mock.calls[1]?.[1]).toBeInstanceOf(GetObjectCommand);
    expect(signUrl.mock.calls[1]?.[2]).toEqual({ expiresIn: 300 });

    await expect(
      provider.getPresignedPutUrl(key, { expiresInSeconds: 601 })
    ).rejects.toThrow();

    // presigned PUT with signed ContentLength and ChecksumSHA256
    const signedPutUrl = await provider.getPresignedPutUrl(key, {
      contentLength: 42,
      checksumSha256Base64: Buffer.from(VALID_HASH, "hex").toString("base64"),
    });
    expect(signedPutUrl).toContain(key);
    const signedPutCmd = signUrl.mock.calls[2]?.[1] as PutObjectCommand;
    expect(signedPutCmd.input).toMatchObject({
      Bucket: "unit-bucket",
      Key: key,
      ContentLength: 42,
      ChecksumSHA256: Buffer.from(VALID_HASH, "hex").toString("base64"),
    });

    await expect(
      provider.getPresignedPutUrl(key, { contentLength: -1 })
    ).rejects.toThrow();
  });

  it("validates repo object prefixes and paginates listKeys and batched deletePrefix", async () => {
    const prefix = buildRepoObjectsPrefix(VALID_REPO_ID);
    expect(prefix).toBe(`repos/${VALID_REPO_ID}/objects/`);
    expect(assertValidRepoObjectsPrefix(prefix)).toBe(prefix);

    for (const bad of ["", "repos/", `repos/${VALID_REPO_ID}/`, "../etc/", `${prefix}extra`]) {
      expect(() => assertValidRepoObjectsPrefix(bad)).toThrow();
    }

    const send = vi.fn<S3ClientLike["send"]>();
    const provider = new S3StorageProvider(
      { bucket: "unit-bucket", region: "us-east-1" },
      { client: { send } }
    );

    const k1 = `${prefix}${"a".repeat(64)}`;
    const k2 = `${prefix}${"b".repeat(64)}`;
    send
      .mockResolvedValueOnce({
        Contents: [{ Key: k1 }],
        IsTruncated: true,
        NextContinuationToken: "tok-1",
      })
      .mockResolvedValueOnce({
        Contents: [{ Key: k2 }],
        IsTruncated: false,
      })
      .mockResolvedValueOnce({ Errors: [] });

    const deleted = await provider.deletePrefix(prefix);
    expect(deleted).toBe(2);
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(ListObjectsV2Command);
    expect(send.mock.calls[1]?.[0]).toBeInstanceOf(ListObjectsV2Command);
    expect(send.mock.calls[2]?.[0]).toBeInstanceOf(DeleteObjectsCommand);
    expect((send.mock.calls[2]?.[0] as DeleteObjectsCommand).input.Delete?.Objects).toEqual([
      { Key: k1 },
      { Key: k2 },
    ]);
  });
});
