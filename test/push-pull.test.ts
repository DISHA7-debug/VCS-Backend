import { hashBlob, hashCommit, hashTree, type TreeEntry } from "@reposphere/core";
import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { AuditLogModel } from "../src/db/models/AuditLog";
import { BranchModel } from "../src/db/models/Branch";
import { CommitModel } from "../src/db/models/Commit";
import { PersonalAccessTokenModel } from "../src/db/models/PersonalAccessToken";
import { PushSessionModel } from "../src/db/models/PushSession";
import { RepoBlobModel } from "../src/db/models/RepoBlob";
import { RepositoryModel } from "../src/db/models/Repository";
import { UserModel } from "../src/db/models/User";
import { S3StorageProvider, buildBlobObjectKey } from "../src/services/storage";
import {
  buildIsolatedBucketName,
  destroyTestBucket,
  ensureTestBucket,
} from "./helpers/minioBucket";

const TEST_MONGO_URI = process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

const MINIO_ENDPOINT = process.env.S3_ENDPOINT || "http://127.0.0.1:9000";
const MINIO_REGION = process.env.S3_REGION || "us-east-1";
const MINIO_BUCKET = buildIsolatedBucketName("pushpull");
const MINIO_ACCESS_KEY = process.env.AWS_ACCESS_KEY_ID || "minioadmin";
const MINIO_SECRET_KEY = process.env.AWS_SECRET_ACCESS_KEY || "minioadmin";
const MINIO_CONFIG = {
  endpoint: MINIO_ENDPOINT,
  region: MINIO_REGION,
  accessKeyId: MINIO_ACCESS_KEY,
  secretAccessKey: MINIO_SECRET_KEY,
};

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
    name: "Owner Dev",
    email: "owner@example.com",
    timestampSeconds: params.timestampSeconds ?? 1700000100,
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
      throw new Error(`Missing test fixture bytes for blob ${target.hash}`);
    }
    const res = await fetch(target.putUrl, {
      method: "PUT",
      headers: target.requiredHeaders,
      body: new Uint8Array(body),
    });
    expect(res.status).toBe(200);
  }
}

describe("Phase 2B: Push/Pull protocol, presigned transfer, CAS concurrency, and quotas", () => {
  const app = createApp({ rateLimitEnabled: false });
  const uploadedKeys: string[] = [];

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
    REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS: process.env.REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS,
  };

  let ownerToken = "";
  let ownerId = "";
  let outsiderToken = "";
  let outsiderId = "";
  let repoId = "";
  let readPat = "";
  let writePat = "";

  beforeAll(async () => {
    process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    process.env.REFRESH_TOKEN_PEPPER = process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
    process.env.S3_ENDPOINT = MINIO_ENDPOINT;
    process.env.S3_BUCKET = MINIO_BUCKET;
    process.env.S3_REGION = MINIO_REGION;
    process.env.AWS_ACCESS_KEY_ID = MINIO_ACCESS_KEY;
    process.env.AWS_SECRET_ACCESS_KEY = MINIO_SECRET_KEY;

    await ensureTestBucket(MINIO_BUCKET, MINIO_CONFIG);

    await mongoose.connect(`${TEST_MONGO_URI}_pushpull`);
  });

  afterAll(async () => {
    await destroyTestBucket(MINIO_BUCKET, MINIO_CONFIG);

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
    delete process.env.REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS;

    for (const key of uploadedKeys.splice(0, uploadedKeys.length)) {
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

    const regOutsider = await request(app).post("/api/v1/auth/register").send({
      username: "bob",
      email: "bob@example.com",
      password: "Strong!Password2026",
    });
    outsiderToken = regOutsider.body.accessToken;
    outsiderId = regOutsider.body.user.id;

    const repoRes = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ name: "demo-repo", visibility: "public" });
    repoId = repoRes.body.repository.id;

    const readPatRes = await request(app)
      .post("/api/v1/me/tokens")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ name: "readonly-cli", scopes: ["repo:read"] });
    readPat = readPatRes.body.token;

    const writePatRes = await request(app)
      .post("/api/v1/me/tokens")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ name: "readwrite-cli", scopes: ["repo:write"] });
    writePat = writePatRes.body.token;
  });

  it("completes full push/init -> MinIO PUT -> push/finalize -> pull/plan -> blob download flow without double counting blobs", async () => {
    const c1 = makeCommit({
      files: [{ path: "README.md", content: "# Hello RepoSphere\n" }],
      parents: [],
      message: "Initial commit",
      timestampSeconds: 1700000100,
    });
    const c2 = makeCommit({
      files: [
        { path: "README.md", content: "# Hello RepoSphere\n" }, // reused blob
        { path: "bin/run.sh", content: "#!/bin/sh\necho hi\n", mode: "100755" },
      ],
      parents: [c1.payload.hash],
      message: "Add run script",
      timestampSeconds: 1700000200,
    });

    const allBlobs = new Map([...c1.blobs, ...c2.blobs]);
    for (const h of allBlobs.keys()) {
      uploadedKeys.push(buildBlobObjectKey(repoId, h));
    }

    const initRes = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${writePat}`)
      .send({
        branch: "main",
        expectedOldHead: null,
        commits: [c2.payload, c1.payload], // test parent/child topological handling
      });

    expect(initRes.status).toBe(200);
    expect(initRes.body.missingBlobs).toHaveLength(2);

    await uploadMissingBlobs(initRes.body.missingBlobs, allBlobs);

    const finalizeRes = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/finalize")
      .set("Authorization", `Bearer ${writePat}`)
      .send({
        pushId: initRes.body.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: c2.payload.hash,
        commits: [c2.payload, c1.payload],
      });

    expect(finalizeRes.status).toBe(200);
    expect(finalizeRes.body.head).toBe(c2.payload.hash);
    const expectedTotalBytes = [...allBlobs.values()].reduce((sum, b) => sum + b.byteLength, 0);
    expect(finalizeRes.body.addedBytes).toBe(expectedTotalBytes);

    // Clone plan (have=null) returns commits topologically: parent c1 before child c2
    const clonePlanRes = await request(app)
      .get("/api/v1/repos/alice/demo-repo/pull/plan?branch=main&have=null")
      .set("Authorization", `Bearer ${readPat}`);
    expect(clonePlanRes.status).toBe(200);
    expect(clonePlanRes.body.head).toBe(c2.payload.hash);
    expect(clonePlanRes.body.commits.map((c: { hash: string }) => c.hash)).toEqual([
      c1.payload.hash,
      c2.payload.hash,
    ]);
    expect(clonePlanRes.body.blobHashes.sort()).toEqual([...allBlobs.keys()].sort());

    // Incremental pull plan from c1 returns only c2
    const pullPlanRes = await request(app).get(
      `/api/v1/repos/alice/demo-repo/pull/plan?branch=main&have=${c1.payload.hash}`
    );
    expect(pullPlanRes.status).toBe(200);
    expect(pullPlanRes.body.commits.map((c: { hash: string }) => c.hash)).toEqual([
      c2.payload.hash,
    ]);

    // Download URLs & hash verification
    const dlRes = await request(app)
      .post("/api/v1/repos/alice/demo-repo/blobs/download-urls")
      .set("Authorization", `Bearer ${readPat}`)
      .send({ hashes: [...allBlobs.keys()] });
    expect(dlRes.status).toBe(200);
    expect(dlRes.body.urls).toHaveLength(2);

    for (const item of dlRes.body.urls as Array<{ hash: string; getUrl: string }>) {
      const getRes = await fetch(item.getUrl);
      expect(getRes.status).toBe(200);
      const downloaded = Buffer.from(await getRes.arrayBuffer());
      expect(hashBlob(downloaded)).toBe(item.hash);
      expect(downloaded.equals(allBlobs.get(item.hash)!)).toBe(true);
    }

    // Second push reusing existing README blob + adding one small new blob: must NOT double-count README
    const c3 = makeCommit({
      files: [
        { path: "README.md", content: "# Hello RepoSphere\n" },
        { path: "notes.txt", content: "extra\n" },
      ],
      parents: [c2.payload.hash],
      message: "Add notes",
      timestampSeconds: 1700000300,
    });
    const newBlobHash = [...c3.blobs.keys()].find((h) => !allBlobs.has(h))!;
    uploadedKeys.push(buildBlobObjectKey(repoId, newBlobHash));

    const init2 = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${writePat}`)
      .send({
        branch: "main",
        expectedOldHead: c2.payload.hash,
        commits: [c3.payload],
      });
    expect(init2.status).toBe(200);
    expect(init2.body.missingBlobs.map((b: { hash: string }) => b.hash)).toEqual([newBlobHash]);

    await uploadMissingBlobs(init2.body.missingBlobs, c3.blobs);
    const fin2 = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/finalize")
      .set("Authorization", `Bearer ${writePat}`)
      .send({
        pushId: init2.body.pushId,
        branch: "main",
        expectedOldHead: c2.payload.hash,
        newHead: c3.payload.hash,
        commits: [c3.payload],
      });
    expect(fin2.status).toBe(200);
    expect(fin2.body.addedBytes).toBe(c3.blobs.get(newBlobHash)!.byteLength);

    const repoDoc = await RepositoryModel.findById(repoId).lean();
    expect(repoDoc?.sizeBytes).toBe(expectedTotalBytes + c3.blobs.get(newBlobHash)!.byteLength);
  });

  it("resolves concurrent push races on expectedOldHead with exactly one 200 and one 409 NON_FAST_FORWARD without quota leak", async () => {
    const c1 = makeCommit({
      files: [{ path: "base.txt", content: "base" }],
      parents: [],
      message: "Base",
    });
    uploadedKeys.push(buildBlobObjectKey(repoId, [...c1.blobs.keys()][0]!));

    const baseInit = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c1.payload] });
    await uploadMissingBlobs(baseInit.body.missingBlobs, c1.blobs);
    const baseFin = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/finalize")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        pushId: baseInit.body.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: c1.payload.hash,
        commits: [c1.payload],
      });
    expect(baseFin.status).toBe(200);

    // Two concurrent divergent pushes building on c1
    const c2a = makeCommit({
      files: [
        { path: "base.txt", content: "base" },
        { path: "a.txt", content: "branch A payload" },
      ],
      parents: [c1.payload.hash],
      message: "Push A",
      timestampSeconds: 1700000500,
    });
    const c2b = makeCommit({
      files: [
        { path: "base.txt", content: "base" },
        { path: "b.txt", content: "branch B payload longer" },
      ],
      parents: [c1.payload.hash],
      message: "Push B",
      timestampSeconds: 1700000501,
    });

    for (const h of [...c2a.blobs.keys(), ...c2b.blobs.keys()]) {
      uploadedKeys.push(buildBlobObjectKey(repoId, h));
    }

    // Grant bob write collaborator access so two distinct actors race on the same branch
    // without triggering same-actor pending-session superseding on push/init.
    await RepositoryModel.updateOne(
      { _id: repoId },
      { $set: { collaborators: [{ user: outsiderId, role: "write" }] } }
    );

    const [initA, initB] = await Promise.all([
      request(app)
        .post("/api/v1/repos/alice/demo-repo/push/init")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({ branch: "main", expectedOldHead: c1.payload.hash, commits: [c2a.payload] }),
      request(app)
        .post("/api/v1/repos/alice/demo-repo/push/init")
        .set("Authorization", `Bearer ${outsiderToken}`)
        .send({ branch: "main", expectedOldHead: c1.payload.hash, commits: [c2b.payload] }),
    ]);
    expect(initA.status).toBe(200);
    expect(initB.status).toBe(200);

    await Promise.all([
      uploadMissingBlobs(initA.body.missingBlobs, c2a.blobs),
      uploadMissingBlobs(initB.body.missingBlobs, c2b.blobs),
    ]);

    const [finA, finB] = await Promise.all([
      request(app)
        .post("/api/v1/repos/alice/demo-repo/push/finalize")
        .set("Authorization", `Bearer ${ownerToken}`)
        .send({
          pushId: initA.body.pushId,
          branch: "main",
          expectedOldHead: c1.payload.hash,
          newHead: c2a.payload.hash,
          commits: [c2a.payload],
        }),
      request(app)
        .post("/api/v1/repos/alice/demo-repo/push/finalize")
        .set("Authorization", `Bearer ${outsiderToken}`)
        .send({
          pushId: initB.body.pushId,
          branch: "main",
          expectedOldHead: c1.payload.hash,
          newHead: c2b.payload.hash,
          commits: [c2b.payload],
        }),
    ]);

    const statuses = [finA.status, finB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const loser = finA.status === 409 ? finA : finB;
    const winner = finA.status === 200 ? finA : finB;
    expect(loser.body.error.code).toBe("NON_FAST_FORWARD");

    const branch = await BranchModel.findOne({ repo: repoId, name: "main" }).lean();
    expect(branch?.head).toBe(winner.body.head);

    // Quota must reflect ONLY base + winning push, zero leaked bytes from loser
    const expectedWinningBytes =
      4 + (winner === finA ? "branch A payload".length : "branch B payload longer".length);
    const repoAfter = await RepositoryModel.findById(repoId).lean();
    const ownerAfter = await UserModel.findById(ownerId).lean();
    expect(repoAfter?.sizeBytes).toBe(expectedWinningBytes);
    expect(ownerAfter?.counts?.storageBytes).toBe(expectedWinningBytes);
  });

  it("handles same-actor concurrent pushes from two terminals by superseding the earlier pending session cleanly", async () => {
    const baseCommit = makeCommit({
      files: [{ path: "seed.txt", content: "seed" }],
      parents: [],
      message: "Seed",
      timestampSeconds: 1700000100,
    });
    for (const h of baseCommit.blobs.keys()) uploadedKeys.push(buildBlobObjectKey(repoId, h));

    const initSeed = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${writePat}`)
      .send({ branch: "main", expectedOldHead: null, commits: [baseCommit.payload] });
    expect(initSeed.status).toBe(200);
    await uploadMissingBlobs(initSeed.body.missingBlobs, baseCommit.blobs);
    expect(
      (
        await request(app)
          .post("/api/v1/repos/alice/demo-repo/push/finalize")
          .set("Authorization", `Bearer ${writePat}`)
          .send({
            pushId: initSeed.body.pushId,
            branch: "main",
            expectedOldHead: null,
            newHead: baseCommit.payload.hash,
            commits: [baseCommit.payload],
          })
      ).status
    ).toBe(200);

    const terminalA = makeCommit({
      files: [{ path: "seed.txt", content: "terminal A update" }],
      parents: [baseCommit.payload.hash],
      message: "Terminal A push",
      timestampSeconds: 1700000200,
    });
    const terminalB = makeCommit({
      files: [{ path: "seed.txt", content: "terminal B newer update" }],
      parents: [baseCommit.payload.hash],
      message: "Terminal B push",
      timestampSeconds: 1700000201,
    });
    for (const h of [...terminalA.blobs.keys(), ...terminalB.blobs.keys()]) {
      uploadedKeys.push(buildBlobObjectKey(repoId, h));
    }

    // Same user initiates push from Terminal A, then supersedes it with Terminal B on the same branch
    const initA = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${writePat}`)
      .send({
        branch: "main",
        expectedOldHead: baseCommit.payload.hash,
        commits: [terminalA.payload],
      });
    expect(initA.status).toBe(200);

    const initB = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${writePat}`)
      .send({
        branch: "main",
        expectedOldHead: baseCommit.payload.hash,
        commits: [terminalB.payload],
      });
    expect(initB.status).toBe(200);

    await Promise.all([
      uploadMissingBlobs(initA.body.missingBlobs, terminalA.blobs),
      uploadMissingBlobs(initB.body.missingBlobs, terminalB.blobs),
    ]);

    // Terminal A's superseded session is cleanly rejected with PUSH_SESSION_EXPIRED and clear guidance
    const finA = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/finalize")
      .set("Authorization", `Bearer ${writePat}`)
      .send({
        pushId: initA.body.pushId,
        branch: "main",
        expectedOldHead: baseCommit.payload.hash,
        newHead: terminalA.payload.hash,
        commits: [terminalA.payload],
      });
    expect(finA.status).toBe(409);
    expect(finA.body.error.code).toBe("PUSH_SESSION_EXPIRED");
    expect(finA.body.error.message).toMatch(/superseded/i);

    // Terminal B completes cleanly with zero quota leakage from Terminal A
    const finB = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/finalize")
      .set("Authorization", `Bearer ${writePat}`)
      .send({
        pushId: initB.body.pushId,
        branch: "main",
        expectedOldHead: baseCommit.payload.hash,
        newHead: terminalB.payload.hash,
        commits: [terminalB.payload],
      });
    expect(finB.status).toBe(200);

    const expectedBytes = "seed".length + "terminal B newer update".length;
    const repoDoc = await RepositoryModel.findById(repoId).lean();
    expect(repoDoc?.sizeBytes).toBe(expectedBytes);
  });

  it("enforces auth, PAT scopes, unverified-email policy, private 404 masking, and cross-repo blob isolation", async () => {
    const c1 = makeCommit({
      files: [{ path: "doc.txt", content: "public doc" }],
      parents: [],
      message: "Doc",
    });
    const blobHash = [...c1.blobs.keys()][0]!;
    uploadedKeys.push(buildBlobObjectKey(repoId, blobHash));

    // Read-only PAT cannot push
    const roPush = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${readPat}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c1.payload] });
    expect(roPush.status).toBe(403);
    expect(roPush.body.error.code).toBe("INSUFFICIENT_SCOPE");

    const roFinalize = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/finalize")
      .set("Authorization", `Bearer ${readPat}`)
      .send({
        branch: "main",
        expectedOldHead: null,
        newHead: c1.payload.hash,
        commits: [c1.payload],
      });
    expect(roFinalize.status).toBe(403);
    expect(roFinalize.body.error.code).toBe("INSUFFICIENT_SCOPE");

    // Non-member outsider gets 403 pushing to public repo
    const outsiderPush = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${outsiderToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c1.payload] });
    expect(outsiderPush.status).toBe(403);

    // Verified email enforcement on public repo push when enabled
    process.env.REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS = "true";
    const unverifiedPush = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c1.payload] });
    expect(unverifiedPush.status).toBe(403);
    expect(unverifiedPush.body.error.code).toBe("EMAIL_NOT_VERIFIED");
    delete process.env.REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS;

    // Push c1 into alice/demo-repo so blobHash exists there
    const init = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c1.payload] });
    await uploadMissingBlobs(init.body.missingBlobs, c1.blobs);
    await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/finalize")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        pushId: init.body.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: c1.payload.hash,
        commits: [c1.payload],
      });

    // Cross-repo blob oracle: bob's repo must NOT issue download URL for alice's blob
    await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${outsiderToken}`)
      .send({ name: "bob-private", visibility: "private" });

    const crossRepoDl = await request(app)
      .post("/api/v1/repos/bob/bob-private/blobs/download-urls")
      .set("Authorization", `Bearer ${outsiderToken}`)
      .send({ hashes: [blobHash] });
    expect(crossRepoDl.status).toBe(404);
    expect(crossRepoDl.body.error.code).toBe("BLOB_NOT_FOUND");

    // Private repo returns 404 to non-members on pull/plan, download-urls, and push/init
    const privPull = await request(app)
      .get("/api/v1/repos/bob/bob-private/pull/plan")
      .set("Authorization", `Bearer ${ownerToken}`);
    expect(privPull.status).toBe(404);

    const privPush = await request(app)
      .post("/api/v1/repos/bob/bob-private/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c1.payload] });
    expect(privPush.status).toBe(404);
  });

  it("rejects missing, oversize, or mismatched blobs and hostile paths/forged hashes/batch caps while releasing reserved quota", async () => {
    const c1 = makeCommit({
      files: [{ path: "file.txt", content: "exact size 12" }],
      parents: [],
      message: "Good commit",
    });
    const blobHash = [...c1.blobs.keys()][0]!;
    const key = buildBlobObjectKey(repoId, blobHash);
    uploadedKeys.push(key);

    // 1. Finalize without uploading blob -> 400 BLOB_MISSING and release quota
    const initMissing = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c1.payload] });
    expect(initMissing.status).toBe(200);
    expect((await RepositoryModel.findById(repoId).lean())?.sizeBytes).toBe(13);

    const finMissing = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/finalize")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        pushId: initMissing.body.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: c1.payload.hash,
        commits: [c1.payload],
      });
    expect(finMissing.status).toBe(400);
    expect(finMissing.body.error.code).toBe("BLOB_MISSING");
    expect((await RepositoryModel.findById(repoId).lean())?.sizeBytes).toBe(0);
    expect((await UserModel.findById(ownerId).lean())?.counts?.storageBytes).toBe(0);

    // 2. Upload wrong-size bytes directly via storage.put -> finalize rejects 400 BLOB_SIZE_MISMATCH
    await storage.put(key, Buffer.from("wrong-bytes-diff-len"));
    const initMismatch = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c1.payload] });
    expect(initMismatch.status).toBe(200);
    expect(initMismatch.body.missingBlobs).toHaveLength(1); // detected wrong size!

    const finMismatch = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/finalize")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        pushId: initMismatch.body.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: c1.payload.hash,
        commits: [c1.payload],
      });
    expect(finMismatch.status).toBe(400);
    expect(finMismatch.body.error.code).toBe("BLOB_SIZE_MISMATCH");
    expect((await RepositoryModel.findById(repoId).lean())?.sizeBytes).toBe(0);

    // 3. Hostile path (../escape) & invalid symlink mode (120000) & forged commit hash
    const hostileCommit = {
      ...c1.payload,
      tree: [{ ...c1.payload.tree[0]!, path: "../escape.txt" }],
    };
    const hostileRes = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [hostileCommit] });
    expect(hostileRes.status).toBe(400);

    const symlinkCommit = {
      ...c1.payload,
      tree: [{ ...c1.payload.tree[0]!, mode: "120000" }],
    };
    const symlinkRes = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [symlinkCommit] });
    expect(symlinkRes.status).toBe(400);

    const forgedHashRes = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        branch: "main",
        expectedOldHead: null,
        commits: [{ ...c1.payload, message: "tampered message" }],
      });
    expect(forgedHashRes.status).toBe(400);
    expect(forgedHashRes.body.error.code).toBe("HASH_MISMATCH");

    const oversizeCommit = {
      ...c1.payload,
      tree: [{ ...c1.payload.tree[0]!, size: 50 * 1024 * 1024 + 1 }],
    };
    const oversizeRes = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [oversizeCommit] });
    expect(oversizeRes.status).toBe(400);

    // 4. Batch caps: > 200 presign hashes (init & download-urls) and > 500 commits
    const tooManyHashes = Array.from({ length: 201 }, (_, i) => i.toString(16).padStart(64, "0"));
    const initCapRes = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        branch: "main",
        expectedOldHead: null,
        commits: [c1.payload],
        blobHashes: tooManyHashes,
      });
    expect(initCapRes.status).toBe(400);

    const dlCapRes = await request(app)
      .post("/api/v1/repos/alice/demo-repo/blobs/download-urls")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ hashes: tooManyHashes });
    expect(dlCapRes.status).toBe(400);

    const tooManyCommits = Array.from({ length: 501 }, () => c1.payload);
    const pushCapRes = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: tooManyCommits });
    expect(pushCapRes.status).toBe(400);
  });

  it("enforces quota limits (413) and supports clean retry after partial upload without re-uploading or double reserving", async () => {
    const c1 = makeCommit({
      files: [
        { path: "a.txt", content: "1234567890" }, // 10 bytes
        { path: "b.txt", content: "abcdefghij12345" }, // 15 bytes
      ],
      parents: [],
      message: "Two files",
    });

    const blobHashes = [...c1.blobs.keys()];
    for (const h of blobHashes) {
      uploadedKeys.push(buildBlobObjectKey(repoId, h));
    }

    // Tight quota 20 bytes -> 25 byte push must fail 413 REPO_QUOTA_EXCEEDED
    process.env.REPO_QUOTA_BYTES = "20";
    const overQuota = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c1.payload] });
    expect(overQuota.status).toBe(413);
    expect(overQuota.body.error.code).toBe("REPO_QUOTA_EXCEEDED");
    expect((await RepositoryModel.findById(repoId).lean())?.sizeBytes).toBe(0);

    // Raise quota to 25 bytes (exactly fits 25 bytes total; double reservation would fail!)
    process.env.REPO_QUOTA_BYTES = "25";

    const firstInit = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c1.payload] });
    expect(firstInit.status).toBe(200);
    expect(firstInit.body.missingBlobs).toHaveLength(2);

    // Upload ONLY the first blob, then simulate client interruption and retry push/init
    const [firstTarget, secondTarget] = firstInit.body.missingBlobs as Array<{
      hash: string;
      putUrl: string;
      requiredHeaders: Record<string, string>;
    }>;
    await uploadMissingBlobs([firstTarget!], c1.blobs);

    const retryInit = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/init")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({ branch: "main", expectedOldHead: null, commits: [c1.payload] });
    expect(retryInit.status).toBe(200);
    // Retry must succeed inside exact 25B quota AND request ONLY the still-missing blob
    expect(retryInit.body.missingBlobs.map((b: { hash: string }) => b.hash)).toEqual([
      secondTarget!.hash,
    ]);

    await uploadMissingBlobs(retryInit.body.missingBlobs, c1.blobs);
    const finRes = await request(app)
      .post("/api/v1/repos/alice/demo-repo/push/finalize")
      .set("Authorization", `Bearer ${ownerToken}`)
      .send({
        pushId: retryInit.body.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: c1.payload.hash,
        commits: [c1.payload],
      });
    expect(finRes.status).toBe(200);
    expect(finRes.body.addedBytes).toBe(25);
    expect((await RepositoryModel.findById(repoId).lean())?.sizeBytes).toBe(25);
    expect((await UserModel.findById(ownerId).lean())?.counts?.storageBytes).toBe(25);
  });
});
