import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { hashBlob, hashCommit, hashTree, type TreeEntry } from "@reposphere/core";
import { BlobServiceClient } from "@azure/storage-blob";
import mongoose from "mongoose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { BranchModel } from "../src/db/models/Branch";
import { CommitModel } from "../src/db/models/Commit";
import { IssueModel } from "../src/db/models/Issue";
import { PersonalAccessTokenModel } from "../src/db/models/PersonalAccessToken";
import { PushSessionModel } from "../src/db/models/PushSession";
import { RepoBlobModel } from "../src/db/models/RepoBlob";
import { RepositoryModel } from "../src/db/models/Repository";
import { UserModel } from "../src/db/models/User";
import { hashPassword } from "../src/modules/auth/password";
import { signAccessToken } from "../src/modules/auth/tokens";
import {
  AzureBlobStorageProvider,
  buildBlobObjectKey,
  createStorageProviderFromEnv,
} from "../src/services/storage";
import { deleteRepositoryByDoc } from "../src/modules/repos/repos.service";
import { logger } from "../src/config/logger";
import { MIN_ORPHAN_GRACE_MS, runOrphanBlobSweep } from "../src/jobs/orphanSweep";
import {
  finalizePush,
  getBlobOversizeRejectionCount,
  initPush,
  sweepExpiredPushSessions,
} from "../src/modules/vcs/transfer.service";

const AZURITE_CONN_STRING =
  process.env.AZURE_STORAGE_CONNECTION_STRING || "UseDevelopmentStorage=true";
const TEST_MONGO_URI = process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";
const ISOLATED_CONTAINER = `reposphere-az-${crypto.randomUUID().slice(0, 8)}`;

function parseSasExpirySeconds(sasUrl: string): number {
  const parsed = new URL(sasUrl);
  const se = parsed.searchParams.get("se");
  if (!se) return -1;
  return (new Date(se).getTime() - Date.now()) / 1000;
}

describe("AzureBlobStorageProvider & finalized SHA-256 integrity against Azurite", () => {
  const provider = new AzureBlobStorageProvider(
    {
      containerName: ISOLATED_CONTAINER,
      connectionString: AZURITE_CONN_STRING,
    },
    { isProduction: false }
  );

  let server: http.Server;
  let baseUrl: string;
  let userToken: string;
  let username: string;
  let ownerId: string;

  const prevStorageProvider = process.env.STORAGE_PROVIDER;
  const prevAzureContainer = process.env.AZURE_STORAGE_CONTAINER;
  const prevAzureConn = process.env.AZURE_STORAGE_CONNECTION_STRING;

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    process.env.REFRESH_TOKEN_PEPPER = process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
    process.env.STORAGE_PROVIDER = "azure";
    process.env.AZURE_STORAGE_CONTAINER = ISOLATED_CONTAINER;
    process.env.AZURE_STORAGE_CONNECTION_STRING = AZURITE_CONN_STRING;

    await mongoose.connect(`${TEST_MONGO_URI}_storage_azure`);
    await Promise.all([
      UserModel.deleteMany({}),
      RepositoryModel.deleteMany({}),
      BranchModel.deleteMany({}),
      CommitModel.deleteMany({}),
      RepoBlobModel.deleteMany({}),
      PushSessionModel.deleteMany({}),
      IssueModel.deleteMany({}),
      PersonalAccessTokenModel.deleteMany({}),
    ]);

    const suffix = crypto.randomUUID().slice(0, 6);
    username = `azuser-${suffix}`;
    const user = await UserModel.create({
      username,
      email: `${username}@example.com`,
      emailVerified: true,
      passwordHash: await hashPassword("Strong!Pass#123"),
    });
    ownerId = String(user._id);
    userToken = signAccessToken({
      userId: ownerId,
      role: "user",
      tokenVersion: 0,
    });

    const app = createApp({ rateLimitEnabled: false });
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 30_000);

  afterAll(async () => {
    if (prevStorageProvider === undefined) delete process.env.STORAGE_PROVIDER;
    else process.env.STORAGE_PROVIDER = prevStorageProvider;

    if (prevAzureContainer === undefined) delete process.env.AZURE_STORAGE_CONTAINER;
    else process.env.AZURE_STORAGE_CONTAINER = prevAzureContainer;

    if (prevAzureConn === undefined) delete process.env.AZURE_STORAGE_CONNECTION_STRING;
    else process.env.AZURE_STORAGE_CONNECTION_STRING = prevAzureConn;

    const serviceClient = BlobServiceClient.fromConnectionString(AZURITE_CONN_STRING);
    await serviceClient
      .getContainerClient(ISOLATED_CONTAINER)
      .deleteIfExists()
      .catch(() => undefined);

    await mongoose.connection.dropDatabase().catch(() => undefined);
    await mongoose.disconnect();
    server?.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }, 30_000);

  it("uploads via SAS PUT, enforces <=600s private access, streams & downloads via SAS GET, listsKeys, and deletes cleanly", async () => {
    const fromEnv = createStorageProviderFromEnv();
    expect(fromEnv).toBeInstanceOf(AzureBlobStorageProvider);

    const payload = Buffer.from(`RepoSphere Azurite payload ${crypto.randomUUID()}`);
    const hash = crypto.createHash("sha256").update(payload).digest("hex");
    const repoId = "650000000000000000000099";
    const key = buildBlobObjectKey(repoId, hash);

    expect(await provider.head(key)).toBeNull();

    const putUrl = await provider.getPresignedPutUrl(key, {
      contentType: "application/octet-stream",
      contentLength: payload.byteLength,
    });
    const parsedPut = new URL(putUrl);
    expect(parsedPut.pathname).toContain(`/${ISOLATED_CONTAINER}/repos/${repoId}/objects/${hash}`);
    expect(parsedPut.searchParams.get("sr")).toBe("b");
    expect(parsedPut.searchParams.get("sp")).toBe("w");
    expect(parseSasExpirySeconds(putUrl)).toBeLessThanOrEqual(300);
    expect(parseSasExpirySeconds(putUrl)).toBeGreaterThan(200);

    const putRes = await fetch(putUrl, {
      method: "PUT",
      headers: provider.getRequiredPutHeaders({ contentType: "application/octet-stream" }),
      body: payload,
    });
    expect(putRes.ok).toBe(true);

    // Write-only upload SAS must reject reads
    const readWithWriteSas = await fetch(putUrl);
    expect(readWithWriteSas.status).toBe(403);

    // Private container check: direct URL without SAS must be rejected (404 ResourceNotFound / 401)
    const anonymousUrl = `${parsedPut.origin}${parsedPut.pathname}`;
    const anonRes = await fetch(anonymousUrl);
    expect(anonRes.ok).toBe(false);
    expect([403, 404]).toContain(anonRes.status);

    // Metadata + bounded stream read
    const headMeta = await provider.head(key);
    expect(headMeta?.sizeBytes).toBe(payload.byteLength);
    expect(headMeta?.checksumSha256).toBeUndefined();

    // Read-only single-blob SAS (<=300s) downloads exact payload and rejects writes
    const getUrl = await provider.getPresignedGetUrl(key, { expiresInSeconds: 300 });
    const parsedGet = new URL(getUrl);
    expect(parsedGet.searchParams.get("sr")).toBe("b");
    expect(parsedGet.searchParams.get("sp")).toBe("r");
    expect(parseSasExpirySeconds(getUrl)).toBeLessThanOrEqual(300);

    // >300s TTL must be rejected for Azure SAS
    await expect(provider.getPresignedPutUrl(key, { expiresInSeconds: 301 })).rejects.toThrow();
    await expect(provider.getPresignedGetUrl(key, { expiresInSeconds: 301 })).rejects.toThrow();

    const getRes = await fetch(getUrl);
    expect(getRes.ok).toBe(true);
    expect(Buffer.from(await getRes.arrayBuffer()).equals(payload)).toBe(true);

    const writeWithReadSas = await fetch(getUrl, {
      method: "PUT",
      headers: { "x-ms-blob-type": "BlockBlob" },
      body: Buffer.from("forbidden"),
    });
    expect(writeWithReadSas.status).toBe(403);

    await provider.delete(key);
    expect(await provider.head(key)).toBeNull();
  });

  it("supports direct put, listKeys, and isolated batched deletePrefix across repositories", async () => {
    const payload = Buffer.from("azure-direct-put-blob");
    const hash = crypto.createHash("sha256").update(payload).digest("hex");
    const repoA = "6500000000000000000000aa";
    const repoB = "6500000000000000000000bb";
    const keyA = buildBlobObjectKey(repoA, hash);
    const keyB = buildBlobObjectKey(repoB, hash);

    await provider.put(keyA, payload, "text/plain");
    await provider.put(keyB, payload, "text/plain");

    expect(await provider.listKeys(`repos/${repoA}/objects/`)).toEqual([keyA]);
    const deletedCount = await provider.deletePrefix(`repos/${repoA}/objects/`);
    expect(deletedCount).toBe(1);
    expect(await provider.head(keyA)).toBeNull();
    expect(await provider.head(keyB)).not.toBeNull();

    await provider.delete(keyB);
  });

  it("streams new blobs back at finalize for SHA-256 verification, deletes tampered or mismatched uploads, and releases quota", async () => {
    const repo = await RepositoryModel.create({
      owner: ownerId,
      name: `azure-integrity-${crypto.randomUUID().slice(0, 5)}`,
      description: "Azure integrity repo",
      visibility: "private",
      defaultBranch: "main",
    });
    const repoId = String(repo._id);

    const goodBytes = Buffer.from("verified-azure-blob-content-12345", "utf8");
    const goodHash = hashBlob(goodBytes);
    const treeEntries: TreeEntry[] = [
      { path: "README.md", mode: "100644", blob: goodHash, size: goodBytes.byteLength },
    ];
    const treeHash = hashTree(treeEntries);
    const ts = 1765500000;
    const commitHash = hashCommit({
      treeHash,
      parents: [],
      authorName: username,
      authorEmail: `${username}@example.com`,
      timestampSeconds: ts,
      message: "init commit",
    });
    const commitsPayload = [
      {
        hash: commitHash,
        parents: [],
        treeHash,
        tree: treeEntries,
        author: { name: username, email: `${username}@example.com`, timestampSeconds: ts },
        message: "init commit",
      },
    ];

    // 1. Tampered bytes with identical length -> must reject, delete from Azurite, and release quota
    const initBad = await initPush({
      repo,
      actorId: ownerId,
      storage: provider,
      input: {
        branch: "main",
        expectedOldHead: null,
        newHead: commitHash,
        commits: commitsPayload,
      },
    });
    expect(initBad.missingBlobs).toHaveLength(1);
    expect(initBad.missingBlobs[0]?.requiredHeaders["x-ms-blob-type"]).toBe("BlockBlob");

    const tampered = Buffer.from(goodBytes);
    tampered[0] = tampered[0]! ^ 0xff;
    const badPut = await fetch(initBad.missingBlobs[0]!.putUrl, {
      method: "PUT",
      headers: initBad.missingBlobs[0]!.requiredHeaders,
      body: tampered,
    });
    expect(badPut.ok).toBe(true);

    await expect(
      finalizePush({
        repo,
        actorId: ownerId,
        storage: provider,
        input: {
          pushId: initBad.pushId,
          branch: "main",
          expectedOldHead: null,
          newHead: commitHash,
          commits: commitsPayload,
        },
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "BLOB_CHECKSUM_MISMATCH" });

    // Corrupted blob must be deleted from Azurite and reserved quota released
    const key = buildBlobObjectKey(repoId, goodHash);
    expect(await provider.head(key)).toBeNull();
    const repoAfterBad = await RepositoryModel.findById(repoId).lean();
    expect(repoAfterBad?.sizeBytes).toBe(0);

    // 2. Oversized / mismatched length uploaded under valid SAS -> must reject, delete, release quota, and log/count metric
    const oversizeCountBefore = getBlobOversizeRejectionCount();
    const warnSpy = vi.spyOn(logger, "warn");
    const initLen = await initPush({
      repo,
      actorId: ownerId,
      storage: provider,
      input: {
        branch: "main",
        expectedOldHead: null,
        newHead: commitHash,
        commits: commitsPayload,
      },
    });
    expect(initLen.missingBlobs[0]?.expiresInSeconds).toBe(300);
    const lenPutRes = await fetch(initLen.missingBlobs[0]!.putUrl, {
      method: "PUT",
      headers: initLen.missingBlobs[0]!.requiredHeaders,
      body: Buffer.concat([goodBytes, Buffer.from("-extra-bytes")]),
    });
    expect(lenPutRes.ok).toBe(true);
    await expect(
      finalizePush({
        repo,
        actorId: ownerId,
        storage: provider,
        input: {
          pushId: initLen.pushId,
          branch: "main",
          expectedOldHead: null,
          newHead: commitHash,
          commits: commitsPayload,
        },
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "BLOB_SIZE_MISMATCH" });
    expect(await provider.head(key)).toBeNull();
    expect((await RepositoryModel.findById(repoId).lean())?.sizeBytes).toBe(0);
    expect(getBlobOversizeRejectionCount()).toBe(oversizeCountBefore + 1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "storage.blob_oversize_rejected",
        metric: "reposphere_blob_oversize_rejections_total",
      }),
      expect.stringContaining("exceeding declared size")
    );
    warnSpy.mockRestore();

    // 3. Valid upload succeeds cleanly and commits metadata
    const initGood = await initPush({
      repo,
      actorId: ownerId,
      storage: provider,
      input: {
        branch: "main",
        expectedOldHead: null,
        newHead: commitHash,
        commits: commitsPayload,
      },
    });
    await fetch(initGood.missingBlobs[0]!.putUrl, {
      method: "PUT",
      headers: initGood.missingBlobs[0]!.requiredHeaders,
      body: goodBytes,
    });
    const fin = await finalizePush({
      repo,
      actorId: ownerId,
      storage: provider,
      input: {
        pushId: initGood.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: commitHash,
        commits: commitsPayload,
      },
    });
    expect(fin.addedBytes).toBe(goodBytes.byteLength);

    // 4. Subsequent push reusing an already-recorded blob must NOT re-stream existing blobs
    const secondBytes = Buffer.from("second-file-bytes", "utf8");
    const secondHash = hashBlob(secondBytes);
    const secondTree: TreeEntry[] = [
      ...treeEntries,
      { path: "second.txt", mode: "100644", blob: secondHash, size: secondBytes.byteLength },
    ];
    const secondTreeHash = hashTree(secondTree);
    const secondCommitHash = hashCommit({
      treeHash: secondTreeHash,
      parents: [commitHash],
      authorName: username,
      authorEmail: `${username}@example.com`,
      timestampSeconds: ts + 10,
      message: "second commit",
    });
    const secondCommits = [
      {
        hash: secondCommitHash,
        parents: [commitHash],
        treeHash: secondTreeHash,
        tree: secondTree,
        author: { name: username, email: `${username}@example.com`, timestampSeconds: ts + 10 },
        message: "second commit",
      },
    ];

    const refreshedRepo = (await RepositoryModel.findById(repoId))!;
    const initSecond = await initPush({
      repo: refreshedRepo,
      actorId: ownerId,
      storage: provider,
      input: {
        branch: "main",
        expectedOldHead: commitHash,
        newHead: secondCommitHash,
        commits: secondCommits,
      },
    });
    expect(initSecond.missingBlobs.map((b) => b.hash)).toEqual([secondHash]);
    await fetch(initSecond.missingBlobs[0]!.putUrl, {
      method: "PUT",
      headers: initSecond.missingBlobs[0]!.requiredHeaders,
      body: secondBytes,
    });

    const streamSpy = vi.spyOn(provider, "getStream");
    await finalizePush({
      repo: refreshedRepo,
      actorId: ownerId,
      storage: provider,
      input: {
        pushId: initSecond.pushId,
        branch: "main",
        expectedOldHead: commitHash,
        newHead: secondCommitHash,
        commits: secondCommits,
      },
    });
    // Only the newly uploaded secondHash was streamed for SHA-256 verification
    expect(streamSpy).toHaveBeenCalledTimes(1);
    expect(streamSpy).toHaveBeenCalledWith(buildBlobObjectKey(repoId, secondHash));
    streamSpy.mockRestore();

    // Repo deletion wipes Azurite prefix
    const afterSecond = (await RepositoryModel.findById(repoId))!;
    await deleteRepositoryByDoc(afterSecond, ownerId, {}, provider);
    expect(await provider.listKeys(`repos/${repoId}/objects/`)).toEqual([]);
  });

  it("supports end-to-end bundled CLI push and clone backed by AzureBlobStorageProvider + Azurite", async () => {
    const createRes = await fetch(`${baseUrl}/api/v1/repos`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${userToken}`,
      },
      body: JSON.stringify({
        name: "cli-azurite-e2e",
        description: "CLI E2E on Azurite",
        visibility: "private",
      }),
    });
    expect(createRes.status).toBe(201);

    const patRes = await fetch(`${baseUrl}/api/v1/me/tokens`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${userToken}`,
      },
      body: JSON.stringify({
        name: "azurite-e2e-cli",
        scopes: ["repo:read", "repo:write"],
      }),
    });
    expect(patRes.status).toBe(201);
    const { token: pat } = (await patRes.json()) as { token: string };

    const cliBin = path.resolve(process.cwd(), "cli/dist/cli.js");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-cli-azurite-"));
    const configDir = path.join(tmpDir, "cfg");
    const srcDir = path.join(tmpDir, "src");
    const cloneDir = path.join(tmpDir, "clone");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, "hello.txt"), "hello-from-azurite-cli\n", "utf8");

    try {
      const cliEnv = { ...process.env, REPOSPHERE_CONFIG_DIR: configDir };
      const runCli = (args: string[], cwd: string, stdin?: string) =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(process.execPath, [cliBin, ...args], {
            cwd,
            env: cliEnv,
            stdio: ["pipe", "pipe", "pipe"],
          });
          let stderr = "";
          child.stderr.on("data", (chunk) => {
            stderr += String(chunk);
          });
          child.on("error", reject);
          child.on("close", (code) => {
            if (code === 0) resolve();
            else reject(new Error(`CLI ${args.join(" ")} exited ${code}: ${stderr}`));
          });
          if (stdin !== undefined) {
            child.stdin.write(stdin);
          }
          child.stdin.end();
        });

      await runCli(["login", "--api", baseUrl, "--token-stdin"], srcDir, `${pat}\n`);
      await runCli(
        ["init", "--remote", `${baseUrl}/${username}/cli-azurite-e2e`, "--branch", "main"],
        srcDir
      );
      await runCli(["add", "."], srcDir);
      await runCli(["commit", "-m", "cli push via azurite"], srcDir);
      await runCli(["push", "main"], srcDir);
      await runCli(["clone", `${baseUrl}/${username}/cli-azurite-e2e`, cloneDir], tmpDir);

      expect(fs.readFileSync(path.join(cloneDir, "hello.txt"), "utf8")).toBe(
        "hello-from-azurite-cli\n"
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 20_000);

  it("removes unfinalized Azure SAS blobs via session expiry cleanup and orphan sweep (> SAS lifetime grace)", async () => {
    const repo = await RepositoryModel.create({
      owner: ownerId,
      name: `azure-orphan-${crypto.randomUUID().slice(0, 5)}`,
      description: "Azure orphan cleanup repo",
      visibility: "private",
      defaultBranch: "main",
    });
    const repoId = String(repo._id);
    const ts = 1765500500;

    // 1. Session expiry cleanup removes unfinalized SAS uploads and releases quota
    const abandonedBytes = Buffer.from("abandoned-sas-upload-never-finalized", "utf8");
    const abandonedHash = hashBlob(abandonedBytes);
    const abandonedTree: TreeEntry[] = [
      {
        path: "abandoned.txt",
        mode: "100644",
        blob: abandonedHash,
        size: abandonedBytes.byteLength,
      },
    ];
    const abandonedTreeHash = hashTree(abandonedTree);
    const abandonedCommitHash = hashCommit({
      treeHash: abandonedTreeHash,
      parents: [],
      authorName: username,
      authorEmail: `${username}@example.com`,
      timestampSeconds: ts,
      message: "abandoned commit",
    });

    const initAbandoned = await initPush({
      repo,
      actorId: ownerId,
      storage: provider,
      input: {
        branch: "main",
        expectedOldHead: null,
        newHead: abandonedCommitHash,
        commits: [
          {
            hash: abandonedCommitHash,
            parents: [],
            treeHash: abandonedTreeHash,
            tree: abandonedTree,
            author: { name: username, email: `${username}@example.com`, timestampSeconds: ts },
            message: "abandoned commit",
          },
        ],
      },
    });
    expect(initAbandoned.missingBlobs[0]?.expiresInSeconds).toBe(300);

    const abandonedKey = buildBlobObjectKey(repoId, abandonedHash);
    const putAbandoned = await fetch(initAbandoned.missingBlobs[0]!.putUrl, {
      method: "PUT",
      headers: initAbandoned.missingBlobs[0]!.requiredHeaders,
      body: abandonedBytes,
    });
    expect(putAbandoned.ok).toBe(true);
    expect(await provider.head(abandonedKey)).not.toBeNull();

    // Expire push session without calling finalize -> sweep releases quota & deletes Azure blob
    await PushSessionModel.updateOne(
      { _id: initAbandoned.pushId },
      { $set: { expiresAt: new Date(Date.now() - 5_000) } }
    );
    const sessionSweep = await sweepExpiredPushSessions(provider);
    expect(sessionSweep.releasedSessions).toBe(1);
    expect(sessionSweep.deletedObjects).toBe(1);
    expect(await provider.head(abandonedKey)).toBeNull();
    expect((await RepositoryModel.findById(repoId).lean())?.sizeBytes).toBe(0);

    // 2. Orphan sweep enforces grace period strictly longer than Azure 300s SAS lifetime
    const orphanBytes = Buffer.from("dangling-unfinalized-sas-blob", "utf8");
    const orphanHash = hashBlob(orphanBytes);
    const orphanKey = buildBlobObjectKey(repoId, orphanHash);
    const sasPutUrl = await provider.getPresignedPutUrl(orphanKey, {
      expiresInSeconds: 300,
      contentType: "application/octet-stream",
      contentLength: orphanBytes.byteLength,
    });
    const sasPutRes = await fetch(sasPutUrl, {
      method: "PUT",
      headers: provider.getRequiredPutHeaders({ contentType: "application/octet-stream" }),
      body: orphanBytes,
    });
    expect(sasPutRes.ok).toBe(true);
    expect(MIN_ORPHAN_GRACE_MS).toBeGreaterThan(300_000);

    // Grace period shorter than session/SAS window must reject
    await expect(
      runOrphanBlobSweep({ storage: provider, repoId, gracePeriodMs: 300_000 })
    ).rejects.toMatchObject({ statusCode: 400, code: "UNSAFE_GRACE_PERIOD" });

    // Inside grace window (>300s SAS lifetime): unfinalized orphan blob is spared
    const withinGraceReport = await runOrphanBlobSweep({
      storage: provider,
      repoId,
      gracePeriodMs: MIN_ORPHAN_GRACE_MS,
      now: new Date(),
    });
    expect(withinGraceReport.withinGraceCount).toBe(1);
    expect(withinGraceReport.deletedOrWouldDeleteKeys).toEqual([]);
    expect(await provider.head(orphanKey)).not.toBeNull();

    // Past grace window (> SAS lifetime): orphan sweep deletes the unfinalized Azure blob
    const afterGraceReport = await runOrphanBlobSweep({
      storage: provider,
      repoId,
      gracePeriodMs: MIN_ORPHAN_GRACE_MS,
      now: new Date(Date.now() + MIN_ORPHAN_GRACE_MS + 60_000),
    });
    expect(afterGraceReport.deletedOrWouldDeleteKeys).toEqual([orphanKey]);
    expect(await provider.head(orphanKey)).toBeNull();
  });

  it("reads small and zero-byte blobs via provider.get() and provider.getStream() and serves inline blob endpoint", async () => {
    const textBytes = Buffer.from("# Live README\nSmall blob read check.\n", "utf8");
    const textHash = hashBlob(textBytes);
    const emptyBytes = Buffer.alloc(0);
    const emptyHash = hashBlob(emptyBytes);

    const directKey = buildBlobObjectKey("6500000000000000000000cc", textHash);
    const emptyKey = buildBlobObjectKey("6500000000000000000000cc", emptyHash);

    await provider.put(directKey, textBytes, "text/markdown");
    await provider.put(emptyKey, emptyBytes, "text/plain");

    // Verify exact payload read without Azure 416 InvalidRange
    const readBack = await provider.get(directKey);
    expect(readBack?.equals(textBytes)).toBe(true);

    const readEmpty = await provider.get(emptyKey);
    expect(readEmpty).not.toBeNull();
    expect(readEmpty?.byteLength).toBe(0);

    const missing = await provider.get(
      buildBlobObjectKey("6500000000000000000000cc", "0".repeat(64))
    );
    expect(missing).toBeNull();

    const emptyStream = await provider.getStream(emptyKey);
    expect(emptyStream).not.toBeNull();
    const streamChunks: Buffer[] = [];
    for await (const chunk of emptyStream!) {
      streamChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    expect(Buffer.concat(streamChunks).byteLength).toBe(0);

    await provider.deletePrefix("repos/6500000000000000000000cc/objects/");

    // End-to-end API route: push README.md via Azurite and fetch GET /repos/:owner/:name/blob/main/README.md
    const repo = await RepositoryModel.create({
      owner: ownerId,
      name: `azure-blob-read-${crypto.randomUUID().slice(0, 5)}`,
      description: "Inline blob read check",
      visibility: "private",
      defaultBranch: "main",
    });
    const treeEntries: TreeEntry[] = [
      { path: "README.md", mode: "100644", blob: textHash, size: textBytes.byteLength },
      { path: ".gitkeep", mode: "100644", blob: emptyHash, size: 0 },
    ];
    const treeHash = hashTree(treeEntries);
    const commitHash = hashCommit({
      treeHash,
      parents: [],
      authorName: username,
      authorEmail: `${username}@example.com`,
      timestampSeconds: 1765500100,
      message: "readme + empty file",
    });

    const commitsInput = [
      {
        hash: commitHash,
        parents: [],
        treeHash,
        tree: treeEntries,
        author: {
          name: username,
          email: `${username}@example.com`,
          timestampSeconds: 1765500100,
        },
        message: "readme + empty file",
      },
    ];

    const init = await initPush({
      repo,
      actorId: ownerId,
      storage: provider,
      input: {
        branch: "main",
        expectedOldHead: null,
        newHead: commitHash,
        commits: commitsInput,
      },
    });

    for (const missingBlob of init.missingBlobs) {
      const body = missingBlob.hash === textHash ? textBytes : emptyBytes;
      const putRes = await fetch(missingBlob.putUrl, {
        method: "PUT",
        headers: missingBlob.requiredHeaders,
        body,
      });
      expect(putRes.ok).toBe(true);
    }

    await finalizePush({
      repo,
      actorId: ownerId,
      storage: provider,
      input: {
        pushId: init.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: commitHash,
        commits: commitsInput,
      },
    });

    const readmeRes = await fetch(
      `${baseUrl}/api/v1/repos/${username}/${repo.name}/blob/main/README.md`,
      { headers: { Authorization: `Bearer ${userToken}` } }
    );
    expect(readmeRes.status).toBe(200);
    const readmeBody = (await readmeRes.json()) as { mode: string; content: string };
    expect(readmeBody.mode).toBe("inline");
    expect(readmeBody.content).toBe(textBytes.toString("utf8"));

    const emptyApiRes = await fetch(
      `${baseUrl}/api/v1/repos/${username}/${repo.name}/blob/main/.gitkeep`,
      { headers: { Authorization: `Bearer ${userToken}` } }
    );
    expect(emptyApiRes.status).toBe(200);
    const emptyApiBody = (await emptyApiRes.json()) as { mode: string; content: string };
    expect(emptyApiBody.mode).toBe("inline");
    expect(emptyApiBody.content).toBe("");
  });
});
