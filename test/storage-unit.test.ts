import { describe, it, expect, vi } from "vitest";
import type { TokenCredential } from "@azure/identity";
import { BlobSASPermissions, SASProtocol, type BlobServiceClient } from "@azure/storage-blob";
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import {
  AzureBlobStorageProvider,
  S3StorageProvider,
  assertValidBlobKey,
  assertValidRepoObjectsPrefix,
  buildAzureBlobServiceUrl,
  buildBlobObjectKey,
  buildRepoObjectsPrefix,
  buildS3ClientConfig,
  createStorageProviderFromEnv,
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

    await expect(provider.getPresignedPutUrl(key, { expiresInSeconds: 601 })).rejects.toThrow();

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

    await expect(provider.getPresignedPutUrl(key, { contentLength: -1 })).rejects.toThrow();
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

  it("issues User Delegation SAS with Managed Identity / DefaultAzureCredential, enforces <=600s HTTPS-only rules, and selects providers via STORAGE_PROVIDER", async () => {
    const key = buildBlobObjectKey(VALID_REPO_ID, VALID_HASH);
    const existsMock = vi.fn().mockResolvedValue(false);
    const createIfNotExistsMock = vi.fn().mockResolvedValue({ succeeded: true });
    const getPropertiesMock = vi
      .fn()
      .mockResolvedValue({ contentLength: 12, contentType: "text/plain" });
    const blobUrl = `https://reposphereprod.blob.core.windows.net/reposphere-blobs/${key}`;

    const getDelegationKeyMock = vi.fn().mockImplementation(async () => ({
      signedObjectId: "00000000-0000-0000-0000-000000000001",
      signedTenantId: "00000000-0000-0000-0000-000000000002",
      signedStartsOn: new Date(Date.now() - 60_000),
      signedExpiresOn: new Date(Date.now() + 60 * 60_000),
      signedService: "b",
      signedVersion: "2024-11-04",
      value: Buffer.from("unit-test-delegation-hmac-secret").toString("base64"),
    }));

    const mockServiceClient = {
      accountName: "reposphereprod",
      getUserDelegationKey: getDelegationKeyMock,
      getContainerClient: vi.fn().mockReturnValue({
        url: "https://reposphereprod.blob.core.windows.net/reposphere-blobs",
        exists: existsMock,
        createIfNotExists: createIfNotExistsMock,
        getBlockBlobClient: vi.fn().mockReturnValue({
          url: blobUrl,
          getProperties: getPropertiesMock,
        }),
      }),
    } as unknown as BlobServiceClient;

    const generateSasSpy = vi.fn(
      (vals: {
        blobName?: string;
        permissions?: BlobSASPermissions;
        protocol?: SASProtocol;
        contentDisposition?: string;
      }) =>
        ({
          toString: () =>
            `blob=${vals.blobName ?? ""}&sp=${vals.permissions?.toString() ?? ""}&spr=${vals.protocol ?? ""}${vals.contentDisposition ? `&rscd=${encodeURIComponent(vals.contentDisposition)}` : ""}`,
        }) as ReturnType<typeof import("@azure/storage-blob").generateBlobSASQueryParameters>
    );

    const azureProvider = new AzureBlobStorageProvider(
      {
        accountName: "reposphereprod",
        containerName: "reposphere-blobs",
      },
      {
        serviceClient: mockServiceClient,
        generateSas:
          generateSasSpy as unknown as typeof import("@azure/storage-blob").generateBlobSASQueryParameters,
        isProduction: true,
      }
    );

    expect(azureProvider.enforcesUploadChecksumOnPut).toBe(false);
    expect(azureProvider.maxPresignedUrlTtlSeconds).toBe(300);
    expect(azureProvider.getRequiredPutHeaders()).toEqual({
      "Content-Type": "application/octet-stream",
      "x-ms-blob-type": "BlockBlob",
    });

    const putUrl = await azureProvider.getPresignedPutUrl(key, {
      expiresInSeconds: 300,
      contentLength: 12,
      contentType: "application/octet-stream",
    });
    expect(putUrl).toContain(`blob=${key}`);
    expect(putUrl).toContain("sp=w");
    expect(putUrl).not.toContain("sp=cw");
    expect(putUrl).toContain("spr=https");

    // Concurrent & subsequent SAS calls reuse cached UserDelegationKey without calling Entra again
    const [getUrl] = await Promise.all([
      azureProvider.getPresignedGetUrl(key, {
        expiresInSeconds: 120,
        responseContentDisposition: 'attachment; filename="blob.bin"',
      }),
      azureProvider.getPresignedPutUrl(key),
    ]);
    expect(getUrl).toContain(`blob=${key}`);
    expect(getUrl).toContain("sp=r");
    expect(getUrl).toContain("spr=https");
    expect(getUrl).toContain("rscd=attachment");
    expect(getDelegationKeyMock).toHaveBeenCalledTimes(1);

    // Near-expiry key (< 5m buffer remaining) refreshes once before issuing new SAS
    const expiringProvider = new AzureBlobStorageProvider(
      { accountName: "reposphereprod", containerName: "reposphere-blobs" },
      {
        serviceClient: mockServiceClient,
        generateSas:
          generateSasSpy as unknown as typeof import("@azure/storage-blob").generateBlobSASQueryParameters,
        isProduction: true,
      }
    );
    getDelegationKeyMock.mockClear();
    getDelegationKeyMock.mockResolvedValueOnce({
      signedObjectId: "00000000-0000-0000-0000-000000000001",
      signedTenantId: "00000000-0000-0000-0000-000000000002",
      signedStartsOn: new Date(Date.now() - 55 * 60_000),
      signedExpiresOn: new Date(Date.now() + 90_000), // < 5m refresh buffer
      signedService: "b",
      signedVersion: "2024-11-04",
      value: Buffer.from("unit-test-delegation-hmac-secret").toString("base64"),
    });
    await expiringProvider.getPresignedPutUrl(key, { expiresInSeconds: 60 });
    await expiringProvider.getPresignedPutUrl(key, { expiresInSeconds: 180 });
    expect(getDelegationKeyMock).toHaveBeenCalledTimes(2);

    // Container must be created Private without public access modifier
    expect(createIfNotExistsMock).toHaveBeenCalledWith();

    // Expiry > 300s and out-of-range contentLength must reject cleanly
    await expect(
      azureProvider.getPresignedPutUrl(key, { expiresInSeconds: 301 })
    ).rejects.toThrow();
    await expect(
      azureProvider.getPresignedGetUrl(key, { expiresInSeconds: 301 })
    ).rejects.toThrow();
    await expect(
      azureProvider.getPresignedPutUrl(key, { contentLength: 60 * 1024 * 1024 })
    ).rejects.toThrow();

    // Production rejects connection-string mode; local emulator rejects non-local hosts
    expect(
      () =>
        new AzureBlobStorageProvider(
          {
            containerName: "reposphere-blobs",
            connectionString: "UseDevelopmentStorage=true",
          },
          { isProduction: true }
        )
    ).toThrow(/disallowed in production/i);

    expect(
      () =>
        new AzureBlobStorageProvider(
          {
            containerName: "reposphere-blobs",
            connectionString:
              "DefaultEndpointsProtocol=https;AccountName=prodacct;AccountKey=not-a-real-key-placeholder;EndpointSuffix=core.windows.net",
          },
          { isProduction: false }
        )
    ).toThrow(/local Azurite/i);

    expect(buildAzureBlobServiceUrl("RepoSphereProd")).toBe(
      "https://reposphereprod.blob.core.windows.net"
    );

    // Factory selection across minio | s3 | r2 | azure (using explicit credential for DI)
    const r2Provider = createStorageProviderFromEnv({
      STORAGE_PROVIDER: "r2",
      S3_BUCKET: "r2-bucket",
      S3_REGION: "auto",
      S3_ENDPOINT: "https://acct.r2.cloudflarestorage.com",
      AWS_ACCESS_KEY_ID: "r2-key",
      AWS_SECRET_ACCESS_KEY: "r2-secret",
    });
    expect(r2Provider).toBeInstanceOf(S3StorageProvider);
    expect((r2Provider as S3StorageProvider).clientConfig.endpoint).toBe(
      "https://acct.r2.cloudflarestorage.com"
    );

    const azureFromEnv = createStorageProviderFromEnv({
      STORAGE_PROVIDER: "azure",
      AZURE_STORAGE_CONTAINER: "reposphere-local",
      AZURE_STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true",
    });
    expect(azureFromEnv).toBeInstanceOf(AzureBlobStorageProvider);

    const fakeCred = { getToken: vi.fn() } as unknown as TokenCredential;
    const miProvider = new AzureBlobStorageProvider(
      { accountName: "studentacct", containerName: "reposphere-blobs" },
      { credential: fakeCred, isProduction: true }
    );
    expect(miProvider.authMode).toBe("user-delegation");
  });
});
