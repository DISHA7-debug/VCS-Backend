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
import { ActivityDailyModel } from "../src/db/models/ActivityDaily";
import { AuditLogModel } from "../src/db/models/AuditLog";
import { BranchModel } from "../src/db/models/Branch";
import { CommitModel } from "../src/db/models/Commit";
import { PersonalAccessTokenModel } from "../src/db/models/PersonalAccessToken";
import { PushSessionModel } from "../src/db/models/PushSession";
import { RepoBlobModel } from "../src/db/models/RepoBlob";
import { RepositoryModel } from "../src/db/models/Repository";
import { UserModel } from "../src/db/models/User";
import { toUtcDateKey } from "../src/modules/users/activity.service";
import {
  S3StorageProvider,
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
  content: string;
  parents: string[];
  message: string;
  timestampSeconds: number;
  authorName?: string;
  authorEmail?: string;
}) {
  const buf = Buffer.from(params.content, "utf8");
  const blobHash = hashBlob(buf);
  const tree: TreeEntry[] = [
    { mode: "100644", path: "file.txt", blob: blobHash, size: buf.byteLength },
  ];
  const treeHash = hashTree(tree);
  const author = {
    name: params.authorName ?? "Spoofed Name",
    email: params.authorEmail ?? "spoofed@example.com",
    timestampSeconds: params.timestampSeconds,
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
    blobs: new Map([[blobHash, buf]]),
  };
}

async function pushBatch(params: {
  app: ReturnType<typeof createApp>;
  token: string;
  owner: string;
  repoName: string;
  branch: string;
  expectedOldHead: string | null;
  commits: ReturnType<typeof makeCommit>[];
}) {
  const payloads = params.commits.map((c) => c.payload);
  const allBlobs = new Map<string, Buffer>();
  for (const c of params.commits) {
    for (const [h, b] of c.blobs.entries()) allBlobs.set(h, b);
  }

  const initRes = await request(params.app)
    .post(`/api/v1/repos/${params.owner}/${params.repoName}/push/init`)
    .set("Authorization", `Bearer ${params.token}`)
    .send({
      branch: params.branch,
      expectedOldHead: params.expectedOldHead,
      commits: payloads,
    });
  expect(initRes.status).toBe(200);

  for (const target of initRes.body.missingBlobs as Array<{
    hash: string;
    putUrl: string;
    requiredHeaders: Record<string, string>;
  }>) {
    const put = await fetch(target.putUrl, {
      method: "PUT",
      headers: target.requiredHeaders,
      body: new Uint8Array(allBlobs.get(target.hash)!),
    });
    expect(put.status).toBe(200);
  }

  const fin = await request(params.app)
    .post(`/api/v1/repos/${params.owner}/${params.repoName}/push/finalize`)
    .set("Authorization", `Bearer ${params.token}`)
    .send({
      pushId: initRes.body.pushId,
      branch: params.branch,
      expectedOldHead: params.expectedOldHead,
      newHead: payloads[payloads.length - 1]!.hash,
      commits: payloads,
    });
  expect(fin.status).toBe(200);
  return { pushId: initRes.body.pushId as string, finBody: fin.body };
}

describe("Phase 2D (b): ActivityDaily tracking and privacy-aware activity heatmap endpoint", () => {
  const app = createApp({ rateLimitEnabled: false });
  const repoIds: string[] = [];

  const storage = new S3StorageProvider({
    bucket: MINIO_BUCKET,
    region: MINIO_REGION,
    endpoint: MINIO_ENDPOINT,
    accessKeyId: MINIO_ACCESS_KEY,
    secretAccessKey: MINIO_SECRET_KEY,
  });

  let aliceToken = "";
  let bobToken = "";
  let aliceReadPat = "";
  let aliceUserReadOnlyPat = "";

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
        const code =
          (err as { Code?: string; name?: string })?.Code ??
          (err as { name?: string })?.name;
        if (code !== "BucketAlreadyOwnedByYou" && code !== "BucketAlreadyExists") {
          throw err;
        }
      }
    }

    await mongoose.connect(`${TEST_MONGO_URI}_p2d_activity`);
  });

  afterAll(async () => {
    for (const id of repoIds) {
      await storage.deletePrefix(buildRepoObjectsPrefix(id)).catch(() => undefined);
    }
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    for (const id of repoIds.splice(0, repoIds.length)) {
      await storage.deletePrefix(buildRepoObjectsPrefix(id)).catch(() => undefined);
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
      ActivityDailyModel.deleteMany({}),
    ]);

    const regAlice = await request(app).post("/api/v1/auth/register").send({
      username: "alice",
      email: "alice@example.com",
      password: "Strong!Password2026",
    });
    aliceToken = regAlice.body.accessToken;

    const regBob = await request(app).post("/api/v1/auth/register").send({
      username: "bob",
      email: "bob@example.com",
      password: "Strong!Password2026",
    });
    bobToken = regBob.body.accessToken;

    const pat = await request(app)
      .post("/api/v1/me/tokens")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ name: "activity-read", scopes: ["repo:read"] });
    aliceReadPat = pat.body.token;

    const userOnlyPat = await request(app)
      .post("/api/v1/me/tokens")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ name: "user-read-only", scopes: ["user:read"] });
    aliceUserReadOnlyPat = userOnlyPat.body.token;
  });

  it("credits only server UTC receive date to the authenticated pusher even on backdated/spoofed commits and isolates private repo activity", async () => {
    const pubRepo = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ name: "pub-heatmap", visibility: "public" });
    repoIds.push(pubRepo.body.repository.id);

    const privRepo = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ name: "priv-heatmap", visibility: "private" });
    repoIds.push(privRepo.body.repository.id);

    // Backdated to 2001-01-01 and author set to Bob's name/email -> MUST credit Alice on TODAY's UTC date!
    const backdatedEpoch = Math.floor(new Date("2001-01-01T12:00:00Z").getTime() / 1000);
    const c1 = makeCommit({
      content: "pub-1",
      parents: [],
      message: "Backdated commit 1",
      timestampSeconds: backdatedEpoch,
      authorName: "bob",
      authorEmail: "bob@example.com",
    });
    const c2 = makeCommit({
      content: "pub-2",
      parents: [c1.payload.hash],
      message: "Backdated commit 2",
      timestampSeconds: backdatedEpoch + 60,
      authorName: "bob",
      authorEmail: "bob@example.com",
    });

    const pubPush = await pushBatch({
      app,
      token: aliceToken,
      owner: "alice",
      repoName: "pub-heatmap",
      branch: "main",
      expectedOldHead: null,
      commits: [c1, c2],
    });

    // Idempotent retry of finalize must NOT double-count ActivityDaily
    const replay = await request(app)
      .post("/api/v1/repos/alice/pub-heatmap/push/finalize")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        pushId: pubPush.pushId,
        branch: "main",
        expectedOldHead: null,
        newHead: c2.payload.hash,
        commits: [c1.payload, c2.payload],
      });
    expect(replay.status).toBe(200);

    // Private repo push: 3 commits pushed by Alice
    const p1 = makeCommit({
      content: "priv-1",
      parents: [],
      message: "Priv 1",
      timestampSeconds: 1700000100,
    });
    const p2 = makeCommit({
      content: "priv-2",
      parents: [p1.payload.hash],
      message: "Priv 2",
      timestampSeconds: 1700000200,
    });
    const p3 = makeCommit({
      content: "priv-3",
      parents: [p2.payload.hash],
      message: "Priv 3",
      timestampSeconds: 1700000300,
    });

    await pushBatch({
      app,
      token: aliceToken,
      owner: "alice",
      repoName: "priv-heatmap",
      branch: "main",
      expectedOldHead: null,
      commits: [p1, p2, p3],
    });

    const todayUtc = toUtcDateKey();

    // 1. Querying historical 2001 range -> ZERO activity on 2001-01-01
    const oldRange = await request(app).get(
      "/api/v1/users/alice/activity?from=2001-01-01&to=2001-12-31"
    );
    expect(oldRange.status).toBe(200);
    expect(oldRange.body.totalCommits).toBe(0);
    expect(oldRange.body.items).toEqual([]);

    // 2. Spoofed author (Bob) gets ZERO activity credited
    const bobAct = await request(app).get("/api/v1/users/bob/activity");
    expect(bobAct.status).toBe(200);
    expect(bobAct.body.totalCommits).toBe(0);

    // 3. Anonymous & Bob see ONLY Alice's 2 public repo commits (private 3 hidden!)
    const anonView = await request(app).get("/api/v1/users/alice/activity");
    expect(anonView.status).toBe(200);
    expect(anonView.body.totalCommits).toBe(2);
    expect(anonView.body.items).toEqual([{ date: todayUtc, count: 2 }]);

    const bobView = await request(app)
      .get("/api/v1/users/alice/activity")
      .set("Authorization", `Bearer ${bobToken}`);
    expect(bobView.status).toBe(200);
    expect(bobView.body.totalCommits).toBe(2);
    expect(bobView.body.items).toEqual([{ date: todayUtc, count: 2 }]);

    // 4. Alice (via JWT or explicit repo:read PAT) sees ALL 5 commits (2 public + 3 private)
    const aliceSelfJwt = await request(app)
      .get("/api/v1/users/alice/activity")
      .set("Authorization", `Bearer ${aliceToken}`);
    expect(aliceSelfJwt.status).toBe(200);
    expect(aliceSelfJwt.body.totalCommits).toBe(5);
    expect(aliceSelfJwt.body.items).toEqual([{ date: todayUtc, count: 5 }]);

    const aliceSelfPat = await request(app)
      .get("/api/v1/users/alice/activity")
      .set("Authorization", `Bearer ${aliceReadPat}`);
    expect(aliceSelfPat.status).toBe(200);
    expect(aliceSelfPat.body.totalCommits).toBe(5);

    // 5. Alice's PAT WITHOUT explicit repo:read scope (e.g. user:read only) NEVER exposes private counts
    const aliceUnscopedPat = await request(app)
      .get("/api/v1/users/alice/activity")
      .set("Authorization", `Bearer ${aliceUserReadOnlyPat}`);
    expect(aliceUnscopedPat.status).toBe(200);
    expect(aliceUnscopedPat.body.totalCommits).toBe(2);
    expect(aliceUnscopedPat.body.items).toEqual([{ date: todayUtc, count: 2 }]);
  });

  it("enforces max 366-day range and omits private-only days from non-owners completely", async () => {
    const privRepo = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ name: "only-private", visibility: "private" });
    repoIds.push(privRepo.body.repository.id);

    const c1 = makeCommit({
      content: "secret commit",
      parents: [],
      message: "Secret",
      timestampSeconds: 1700000100,
    });
    await pushBatch({
      app,
      token: aliceToken,
      owner: "alice",
      repoName: "only-private",
      branch: "main",
      expectedOldHead: null,
      commits: [c1],
    });

    // Outsider sees empty items[] (not even count: 0 entry hinting at private activity)
    const outsiderRes = await request(app).get("/api/v1/users/alice/activity");
    expect(outsiderRes.status).toBe(200);
    expect(outsiderRes.body.items).toEqual([]);
    expect(outsiderRes.body.totalCommits).toBe(0);

    // Date span 366 days inclusive (2025-01-01 to 2026-01-01 = 366 days) allowed
    const maxAllowed = await request(app).get(
      "/api/v1/users/alice/activity?from=2025-01-01&to=2026-01-01"
    );
    expect(maxAllowed.status).toBe(200);

    // 367 days rejected (400 DATE_RANGE_TOO_LARGE)
    const tooLong = await request(app).get(
      "/api/v1/users/alice/activity?from=2025-01-01&to=2026-01-02"
    );
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error.code).toBe("DATE_RANGE_TOO_LARGE");

    // Reversed range rejected (400 INVALID_DATE_RANGE)
    const reversed = await request(app).get(
      "/api/v1/users/alice/activity?from=2026-05-10&to=2026-05-01"
    );
    expect(reversed.status).toBe(400);
    expect(reversed.body.error.code).toBe("INVALID_DATE_RANGE");
  });
});
