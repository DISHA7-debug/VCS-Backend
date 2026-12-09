import {
  CreateBucketCommand,
  HeadBucketCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { hashBlob, hashCommit, hashTree, type TreeEntry } from "@reposphere/core";
import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { LIMITS } from "../src/config/constants";
import { AuditLogModel } from "../src/db/models/AuditLog";
import { BranchModel } from "../src/db/models/Branch";
import { CommitModel } from "../src/db/models/Commit";
import { PersonalAccessTokenModel } from "../src/db/models/PersonalAccessToken";
import { PushSessionModel } from "../src/db/models/PushSession";
import { RepoBlobModel } from "../src/db/models/RepoBlob";
import { RepositoryModel } from "../src/db/models/Repository";
import { UserModel } from "../src/db/models/User";
import {
  purgeOrphanRepositoryObjects,
  sweepExpiredPushSessions,
} from "../src/modules/vcs/transfer.service";
import {
  S3StorageProvider,
  buildBlobObjectKey,
  buildRepoObjectsPrefix,
} from "../src/services/storage";

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

const MINIO_ENDPOINT = process.env.S3_ENDPOINT || "http://127.0.0.1:9000";
const MINIO_REGION = process.env.S3_REGION || "us-east-1";
const MINIO_BUCKET = process.env.S3_BUCKET || "reposphere-local";
const MINIO_ACCESS_KEY = process.env.AWS_ACCESS_KEY_ID || "minioadmin";
const MINIO_SECRET_KEY = process.env.AWS_SECRET_ACCESS_KEY || "minioadmin";

function makeCommit(params: {
  files: Array<{ path: string; content: string; mode?: "100644" | "100755" }>;
  parents: string[];
  message: string;
  timestampSeconds?: number;
}) {
  const blobs = new Map<string, Buffer>();
  const tree: TreeEntry[] = params.files.map((f) => {
    const buf = Buffer.from(f.content, "utf8");
    const hash = hashBlob(buf);
    blobs.set(hash, buf);
    return {
      mode: f.mode ?? "100644",
      path: f.path,
      blob: hash,
      size: buf.byteLength,
    };
  });

  const treeHash = hashTree(tree);
  const author = {
    name: "Hardening Dev",
    email: "hardening@example.com",
    timestampSeconds: params.timestampSeconds ?? 1700001000,
  };
  const hash = hashCommit({
    treeHash,
    parents: params.parents,
    authorName: author.name,
    authorEmail: author.email,
    timestampSeconds: author.timestampSeconds,
    message: params.message,
  });

  return {
    payload: {
      hash,
      parents: params.parents,
      treeHash,
      tree,
      author,
      message: params.message,
    },
    blobs,
  };
}

async function uploadMissingBlobs(
  missingBlobs: Array<{
    hash: string;
    putUrl: string;
    requiredHeaders: Record<string, string>;
  }>,
  blobMap: Map<string, Buffer>
): Promise<void> {
  for (const target of missingBlobs) {
    const body = blobMap.get(target.hash);
    if (!body) {
      throw new Error(`Missing blob fixture ${target.hash}`);
    }
    const res = await fetch(target.putUrl, {
      method: "PUT",
      headers: target.requiredHeaders,
      body: new Uint8Array(body),
    });
    expect(res.status).toBe(200);
  }
}

describe("Phase 2B Hardening: abuse cleanup, session binding, idempotent finalize, ChecksumMode, and repo S3 delete", () => {
  const app = createApp({ rateLimitEnabled: false });
  const trackedKeys: string[] = [];

  const storage = new S3StorageProvider({
    bucket: MINIO_BUCKET,
    region: MINIO_REGION,
    endpoint: MINIO_ENDPOINT,
    accessKeyId: MINIO_ACCESS_KEY,
    secretAccessKey: MINIO_SECRET_KEY,
  });

  const prevEnv = {
    S3_ENDPOINT: process.env.S3_ENDPOINT,
    S3_BUCKET: process.env.S3_BUCKET,
    S3_REGION: process.env.S3_REGION,
    AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
    REPO_QUOTA_BYTES: process.env.REPO_QUOTA_BYTES,
    USER_QUOTA_BYTES: process.env.USER_QUOTA_BYTES,
  };

  let ownerToken = "";
  let ownerId = "";
  let collabToken = "";
  let repoId = "";
  let secondRepoId = "";

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    process.env.REFRESH_TOKEN_PEPPER =
      process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
    process.env.S3_ENDPOINT = MINIO_ENDPOINT;
    process.env.S3_BUCKET = MINIO_BUCKET;
    process.env.S3_REGION = MINIO_REGION;
    process.env.AWS_ACCESS_KEY_ID = MINIO_ACCESS_KEY;
    process.env.AWS_SECRET_ACCESS_KEY = MINIO_SECRET_KEY;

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

    await mongoose.connect(`${TEST_MONGO_URI}_p2b_harden`);
  });

  afterAll(async () => {
    for (const key of trackedKeys) {
      await storage.delete(key).catch(() => undefined);
    }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    process.env.REPO_QUOTA_BYTES = String(50 * 1024 * 1024);
    process.env.USER_QUOTA_BYTES = String(100 * 1024 * 1024);

    for (const key of trackedKeys.splice(0, trackedKeys.length)) {
      await storage.delete(key).catch(() => undefined);
    }

    await Promise.all([
      UserModel.deleteMany({}),
      RepositoryModel.deleteMany({}),
      CommitModel.deleteMany({}),
      BranchModel.deleteMany({}),
      RepoBlobModel.deleteMany({}),
      PushSessionModel.deleteMany({}),
      PersonalAccessTokenModel.deleteMany({}),
      AuditLogModel.deleteMany({}),
    ]);

    const regOwner = await request(app).post("/api/v1/auth/register").send({
      username: "alice",
      email: "alice@example.com",
      password: "Strong!Password2026",
    });
    ownerToken = regOwner.body.accessToken;
    ownerId = regOwner.body.user.id;

    const regCollab = await request(app).post("/api/v1/auth/register").send({
      username: "carol",
      email: "carol@example.com",
      password: "Strong!Password2026",
    });
    collabToken = regCollab.body.accessToken;

    const repo1 = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ name: "primary-repo", visibility: "public" });
    repoId = repo1.body.repository.id;

    const repo2 = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ name: "secondary-repo", visibility: "public" });
    secondRepoId = repo2.body.repository.id;

    // Grant Carol write access to primary-repo so we test cross-user push session hijacking within same repo
    await request(app)
      .put("/api/v1/repos/alice/primary-repo/collaborators/carol")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ role: "write" });
  });

  it("deletes unfinalized S3 objects on session expiry or abandon and sweeps orphan objects", async () => {
    const c1 = makeCommit({
      files: [{ path: "abandoned.bin", content: "abandoned-upload-payload-1" }],
      parents: [],
      message: "Abandoned upload",
    });
    const hash1 = [...c1.blobs.keys()][0]!;
    const key1 = buildBlobObjectKey(repoId, hash1);
    trackedKeys.push(key1);

    const initRes = await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c1.payload] });
    expect(initRes.status).toBe(200);
    await uploadMissingBlobs(initRes.body.missingBlobs, c1.blobs);
    expect(await storage.head(key1)).not.toBeNull();

    // Expire PushSession and sweep
    await PushSessionModel.updateOne(
      { _id: initRes.body.pushId },
      { $set: { expiresAt: new Date(Date.now() - 1000) } }
    );
    const sweep = await sweepExpiredPushSessions(storage);
    expect(sweep.releasedSessions).toBe(1);
    expect(sweep.deletedObjects).toBe(1);
    expect(await storage.head(key1)).toBeNull();
    expect((await RepositoryModel.findById(repoId).lean())?.sizeBytes).toBe(0);

    // Superseding a pending push on the same branch with a different blob manifest deletes abandoned blob A immediately
    const cOld = makeCommit({
      files: [{ path: "old.txt", content: "abandoned-blob-A" }],
      parents: [],
      message: "Old manifest",
      timestampSeconds: 1700001100,
    });
    const cNew = makeCommit({
      files: [{ path: "new.txt", content: "replacement-blob-B" }],
      parents: [],
      message: "New manifest",
      timestampSeconds: 1700001101,
    });
    const oldKey = buildBlobObjectKey(repoId, [...cOld.blobs.keys()][0]!);
    const newHash = [...cNew.blobs.keys()][0]!;
    const newKey = buildBlobObjectKey(repoId, newHash);
    trackedKeys.push(oldKey, newKey);

    const initOld = await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "feature-x", expectedOldHead: null, commits: [cOld.payload] });
    await uploadMissingBlobs(initOld.body.missingBlobs, cOld.blobs);
    expect(await storage.head(oldKey)).not.toBeNull();

    const initNew = await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "feature-x", expectedOldHead: null, commits: [cNew.payload] });
    expect(initNew.status).toBe(200);
    // Old abandoned blob must be gone immediately
    expect(await storage.head(oldKey)).toBeNull();

    // Finalize cNew so newKey is legitimate, then plant an unreferenced orphan S3 key and verify orphan sweep removes ONLY the orphan
    await uploadMissingBlobs(initNew.body.missingBlobs, cNew.blobs);
    const finNew = await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/finalize")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        pushId: initNew.body.pushId,
        branch: "feature-x",
        expectedOldHead: null,
        newHead: cNew.payload.hash,
        commits: [cNew.payload],
      });
    expect(finNew.status).toBe(200);

    const orphanHash = "c".repeat(64);
    const orphanKey = buildBlobObjectKey(repoId, orphanHash);
    trackedKeys.push(orphanKey);
    await storage.put(orphanKey, Buffer.from("stray-orphan-bytes"));

    const purged = await purgeOrphanRepositoryObjects(repoId, storage);
    expect(purged.deletedKeys).toEqual([orphanKey]);
    expect(await storage.head(orphanKey)).toBeNull();
    expect(await storage.head(newKey)).not.toBeNull();
  });

  it("enforces per-user pending push session cap and stricter rate limit on push/init", async () => {
    const c = makeCommit({
      files: [{ path: "f.txt", content: "cap test" }],
      parents: [],
      message: "Cap test",
    });

    // Open MAX_PENDING_PUSH_SESSIONS_PER_USER (5) active sessions on separate branches
    for (let i = 0; i < LIMITS.MAX_PENDING_PUSH_SESSIONS_PER_USER; i++) {
      const res = await request(app)
        .post("/api/v1/repos/alice/primary-repo/push/init")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ branch: `b-${i}`, expectedOldHead: null, commits: [c.payload] });
      expect(res.status).toBe(200);
    }

    // 6th pending session must fail 429 TOO_MANY_PENDING_PUSHES
    const sixth = await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "b-overflow", expectedOldHead: null, commits: [c.payload] });
    expect(sixth.status).toBe(429);
    expect(sixth.body.error.code).toBe("TOO_MANY_PENDING_PUSHES");

    // Rate limit enforcement check with rateLimitEnabled: true
    const limitedApp = createApp({ rateLimitEnabled: true });
    for (let i = 0; i < LIMITS.PUSH_INIT_RATE_LIMIT_MAX; i++) {
      const ok = await request(limitedApp)
        .post("/api/v1/repos/alice/secondary-repo/push/init")
        .set("Authorization", `Bearer ${collabToken}`) // Carol gets her own pending quota; test 403/200 rate limited by user
        .send({ branch: "main", expectedOldHead: null, commits: [c.payload] });
      expect(ok.status).not.toBe(429);
    }

    const rateLimited = await request(limitedApp)
      .post("/api/v1/repos/alice/secondary-repo/push/init")
      .set("Authorization", `Bearer ${collabToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c.payload] });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.body.error.code).toBe("RATE_LIMITED");
  });

  it("strictly binds push/finalize to its initialized session/manifest and rejects cross-user or cross-repo sessions", async () => {
    const c1 = makeCommit({
      files: [{ path: "app.ts", content: "console.log(1)\n" }],
      parents: [],
      message: "Commit 1",
    });
    const cExtra = makeCommit({
      files: [{ path: "app.ts", content: "console.log(2)\n" }],
      parents: [],
      message: "Different un-initialized commit",
      timestampSeconds: 1700002000,
    });

    for (const h of c1.blobs.keys()) {
      trackedKeys.push(buildBlobObjectKey(repoId, h));
    }

    const initRes = await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c1.payload] });
    expect(initRes.status).toBe(200);
    await uploadMissingBlobs(initRes.body.missingBlobs, c1.blobs);

    // 1. Missing pushId rejected
    const noPushId = await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/finalize")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        branch: "main",
        expectedOldHead: null,
        newHead: c1.payload.hash,
        commits: [c1.payload],
      });
    expect(noPushId.status).toBe(400);

    // 2. Different branch rejected
    const wrongBranch = await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/finalize")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        pushId: initRes.body.pushId,
        branch: "other-branch",
        expectedOldHead: null,
        newHead: c1.payload.hash,
        commits: [c1.payload],
      });
    expect(wrongBranch.status).toBe(400);
    expect(wrongBranch.body.error.code).toBe("SESSION_MANIFEST_MISMATCH");

    // 3. Altered commits/blobs not in manifest rejected
    const wrongCommit = await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/finalize")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        pushId: initRes.body.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: cExtra.payload.hash,
        commits: [cExtra.payload],
      });
    expect(wrongCommit.status).toBe(400);
    expect(wrongCommit.body.error.code).toBe("SESSION_MANIFEST_MISMATCH");

    // 4. Write collaborator on the SAME repo cannot hijack Alice's pushId
    const otherUser = await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/finalize")
      .set("Authorization", `Bearer ${collabToken}`)
      .send({
        pushId: initRes.body.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: c1.payload.hash,
        commits: [c1.payload],
      });
    expect(otherUser.status).toBe(404);
    expect(otherUser.body.error.code).toBe("PUSH_SESSION_NOT_FOUND");

    // 5. Alice cannot apply primary-repo's pushId onto secondary-repo
    const otherRepo = await request(app)
      .post("/api/v1/repos/alice/secondary-repo/push/finalize")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        pushId: initRes.body.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: c1.payload.hash,
        commits: [c1.payload],
      });
    expect(otherRepo.status).toBe(404);
    expect(otherRepo.body.error.code).toBe("PUSH_SESSION_NOT_FOUND");
  });

  it("makes push/finalize idempotent on retry and verifies HeadObject ChecksumSHA256 against MinIO", async () => {
    const c1 = makeCommit({
      files: [{ path: "hello.txt", content: "exact-payload!" }], // 14 bytes
      parents: [],
      message: "Checksum & idempotency",
    });
    const hash = [...c1.blobs.keys()][0]!;
    const key = buildBlobObjectKey(repoId, hash);
    trackedKeys.push(key);

    // Part A: Upload wrong content of EXACT same length (14 bytes) directly bypassing signed PUT
    const initBad = await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c1.payload] });
    expect(initBad.status).toBe(200);

    await storage.put(key, Buffer.from("TAMPERED-SIZE!", "utf8")); // 14 bytes, wrong SHA-256!

    const finBadChecksum = await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/finalize")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        pushId: initBad.body.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: c1.payload.hash,
        commits: [c1.payload],
      });
    expect(finBadChecksum.status).toBe(400);
    expect(finBadChecksum.body.error.code).toBe("BLOB_CHECKSUM_MISMATCH");
    expect(await storage.head(key)).toBeNull();
    expect((await RepositoryModel.findById(repoId).lean())?.sizeBytes).toBe(0);

    // Part B: Proper presigned upload -> finalize -> retry finalize returns identical 200 idempotently
    const initGood = await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c1.payload] });
    expect(initGood.status).toBe(200);
    await uploadMissingBlobs(initGood.body.missingBlobs, c1.blobs);

    const fin1 = await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/finalize")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        pushId: initGood.body.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: c1.payload.hash,
        commits: [c1.payload],
      });
    expect(fin1.status).toBe(200);
    expect(fin1.body).toEqual({
      branch: "main",
      head: c1.payload.hash,
      commitsCount: 1,
      addedBytes: 14,
    });

    const finRetry = await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/finalize")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        pushId: initGood.body.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: c1.payload.hash,
        commits: [c1.payload],
      });
    expect(finRetry.status).toBe(200);
    expect(finRetry.body).toEqual(fin1.body);
    expect((await RepositoryModel.findById(repoId).lean())?.sizeBytes).toBe(14);
    expect((await UserModel.findById(ownerId).lean())?.counts?.storageBytes).toBe(14);
  });

  it("deletes all S3 objects under repos/<repoId>/objects/ on repository delete while preserving other repos", async () => {
    const c1 = makeCommit({
      files: [
        { path: "a.txt", content: "repo1-file-a" },
        { path: "b.txt", content: "repo1-file-b" },
      ],
      parents: [],
      message: "Push to primary",
    });
    const c2 = makeCommit({
      files: [{ path: "keep.txt", content: "repo2-keep-file" }],
      parents: [],
      message: "Push to secondary",
    });

    for (const h of c1.blobs.keys()) {
      trackedKeys.push(buildBlobObjectKey(repoId, h));
    }
    for (const h of c2.blobs.keys()) {
      trackedKeys.push(buildBlobObjectKey(secondRepoId, h));
    }

    const init1 = await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c1.payload] });
    await uploadMissingBlobs(init1.body.missingBlobs, c1.blobs);
    await request(app)
      .post("/api/v1/repos/alice/primary-repo/push/finalize")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        pushId: init1.body.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: c1.payload.hash,
        commits: [c1.payload],
      });

    const init2 = await request(app)
      .post("/api/v1/repos/alice/secondary-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c2.payload] });
    await uploadMissingBlobs(init2.body.missingBlobs, c2.blobs);
    await request(app)
      .post("/api/v1/repos/alice/secondary-repo/push/finalize")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        pushId: init2.body.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: c2.payload.hash,
        commits: [c2.payload],
      });

    expect(await storage.listKeys(buildRepoObjectsPrefix(repoId))).toHaveLength(2);
    expect(await storage.listKeys(buildRepoObjectsPrefix(secondRepoId))).toHaveLength(1);

    const delRes = await request(app)
      .delete("/api/v1/repos/alice/primary-repo")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(delRes.status).toBe(200);

    expect(await storage.listKeys(buildRepoObjectsPrefix(repoId))).toEqual([]);
    expect(await storage.listKeys(buildRepoObjectsPrefix(secondRepoId))).toHaveLength(1);
    expect((await UserModel.findById(ownerId).lean())?.counts?.storageBytes).toBe(
      "repo2-keep-file".length
    );
  });
});
