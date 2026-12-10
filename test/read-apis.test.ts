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
import { AuditLogModel } from "../src/db/models/AuditLog";
import { BranchModel } from "../src/db/models/Branch";
import { CommitModel } from "../src/db/models/Commit";
import { PersonalAccessTokenModel } from "../src/db/models/PersonalAccessToken";
import { PushSessionModel } from "../src/db/models/PushSession";
import { RepoBlobModel } from "../src/db/models/RepoBlob";
import { RepositoryModel } from "../src/db/models/Repository";
import { UserModel } from "../src/db/models/User";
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
  files: Array<{ path: string; content: Buffer | string; mode?: "100644" | "100755" }>;
  parents: string[];
  message: string;
  timestampSeconds: number;
}) {
  const blobs = new Map<string, Buffer>();
  const tree: TreeEntry[] = params.files.map((f) => {
    const buf =
      typeof f.content === "string" ? Buffer.from(f.content, "utf8") : f.content;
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
    name: "Reader Dev",
    email: "reader@example.com",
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
    blobs,
  };
}

async function pushCommitsToRepo(params: {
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
    for (const [h, b] of c.blobs.entries()) {
      allBlobs.set(h, b);
    }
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
}

describe("Phase 2D (a): Read APIs (branches, commits, tree, blob inline/presign, compare diffs, hostile paths)", () => {
  const app = createApp({ rateLimitEnabled: false });
  const repoIds: string[] = [];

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
  };

  let aliceToken = "";
  let bobToken = "";
  let readPat = "";
  let publicRepoId = "";
  let privateRepoId = "";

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

    await mongoose.connect(`${TEST_MONGO_URI}_p2d_read`);
  });

  afterAll(async () => {
    for (const id of repoIds) {
      await storage.deletePrefix(buildRepoObjectsPrefix(id)).catch(() => undefined);
    }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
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

    const patRes = await request(app)
      .post("/api/v1/me/tokens")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ name: "read-pat", scopes: ["repo:read"] });
    readPat = patRes.body.token;

    const pubRepo = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ name: "web-app", visibility: "public" });
    publicRepoId = pubRepo.body.repository.id;
    repoIds.push(publicRepoId);

    const privRepo = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ name: "secret-app", visibility: "private" });
    privateRepoId = privRepo.body.repository.id;
    repoIds.push(privateRepoId);
  });

  it("supports branches, cursor-paginated commits, commit detail, tree navigation, inline/presigned blobs, and text/binary compare diffs", async () => {
    const bigText = Buffer.alloc(1024 * 1024 + 128, "A"); // > 1 MB inline preview limit

    const c1 = makeCommit({
      files: [
        { path: "README.md", content: "# App v1\nline two\n" },
        { path: "public/index.html", content: "<script>alert(1)</script>" },
        { path: "assets/logo.bin", content: Buffer.from([0x00, 0x89, 0x50, 0x4e]) },
        { path: "remove-me.txt", content: "old content" },
      ],
      parents: [],
      message: "Commit 1",
      timestampSeconds: 1700000100,
    });
    const c2 = makeCommit({
      files: [
        { path: "README.md", content: "# App v2\nline two\nextra line\n" },
        { path: "public/index.html", content: "<script>alert(1)</script>" },
        { path: "assets/logo.bin", content: Buffer.from([0x00, 0xff, 0x01, 0x02]) },
        { path: "src/big.txt", content: bigText },
        { path: "src/new.ts", content: "export const ok = true;\n" },
      ],
      parents: [c1.payload.hash],
      message: "Commit 2",
      timestampSeconds: 1700000200,
    });
    const c3 = makeCommit({
      files: c2.payload.tree.map((t) => ({
        path: t.path,
        content: c2.blobs.get(t.blob)!,
        mode: t.mode,
      })),
      parents: [c2.payload.hash],
      message: "Commit 3",
      timestampSeconds: 1700000300,
    });

    await pushCommitsToRepo({
      app,
      token: aliceToken,
      owner: "alice",
      repoName: "web-app",
      branch: "main",
      expectedOldHead: null,
      commits: [c1, c2, c3],
    });

    // 1. Branches list
    const brRes = await request(app).get("/api/v1/repos/alice/web-app/branches");
    expect(brRes.status).toBe(200);
    expect(brRes.body.items).toHaveLength(1);
    expect(brRes.body.items[0].name).toBe("main");
    expect(brRes.body.items[0].head).toBe(c3.payload.hash);

    // 2. Cursor-paginated commits (limit=2 -> 2 commits + nextCursor -> 1 commit)
    const page1 = await request(app).get(
      "/api/v1/repos/alice/web-app/commits?branch=main&limit=2"
    );
    expect(page1.status).toBe(200);
    expect(page1.body.items.map((c: { hash: string }) => c.hash)).toEqual([
      c3.payload.hash,
      c2.payload.hash,
    ]);
    expect(typeof page1.body.nextCursor).toBe("string");

    const page2 = await request(app).get(
      `/api/v1/repos/alice/web-app/commits?branch=main&limit=2&cursor=${encodeURIComponent(page1.body.nextCursor)}`
    );
    expect(page2.status).toBe(200);
    expect(page2.body.items.map((c: { hash: string }) => c.hash)).toEqual([
      c1.payload.hash,
    ]);
    expect(page2.body.nextCursor).toBeNull();

    // 3. Commit detail
    const detail = await request(app).get(
      `/api/v1/repos/alice/web-app/commits/${c1.payload.hash}`
    );
    expect(detail.status).toBe(200);
    expect(detail.body.commit.message).toBe("Commit 1");
    expect(detail.body.commit.tree.length).toBe(4);

    // 4. Root tree and nested subtree (works by branch name AND commit hash)
    const rootTree = await request(app).get("/api/v1/repos/alice/web-app/tree/main");
    expect(rootTree.status).toBe(200);
    expect(rootTree.body.entries).toEqual([
      { type: "tree", name: "assets", path: "assets" },
      { type: "tree", name: "public", path: "public" },
      { type: "tree", name: "src", path: "src" },
      expect.objectContaining({ type: "blob", name: "README.md", path: "README.md" }),
    ]);

    const subTree = await request(app).get(
      `/api/v1/repos/alice/web-app/tree/${c1.payload.hash}/assets`
    );
    expect(subTree.status).toBe(200);
    expect(subTree.body.entries).toHaveLength(1);
    expect(subTree.body.entries[0].path).toBe("assets/logo.bin");

    // 5. Blob inline (including .html -> returned safely as JSON + nosniff, and text/plain + nosniff on ?raw=1, never text/html)
    const htmlBlob = await request(app).get(
      "/api/v1/repos/alice/web-app/blob/main/public/index.html"
    );
    expect(htmlBlob.status).toBe(200);
    expect(htmlBlob.headers["content-type"]).toContain("application/json");
    expect(htmlBlob.headers["content-type"]).not.toContain("text/html");
    expect(htmlBlob.headers["x-content-type-options"]).toBe("nosniff");
    expect(htmlBlob.body.mode).toBe("inline");
    expect(htmlBlob.body.content).toBe("<script>alert(1)</script>");

    const rawHtmlBlob = await request(app).get(
      "/api/v1/repos/alice/web-app/blob/main/public/index.html?raw=1"
    );
    expect(rawHtmlBlob.status).toBe(200);
    expect(rawHtmlBlob.headers["content-type"]).toContain("text/plain");
    expect(rawHtmlBlob.headers["content-type"]).not.toContain("text/html");
    expect(rawHtmlBlob.headers["x-content-type-options"]).toBe("nosniff");
    expect(rawHtmlBlob.text).toBe("<script>alert(1)</script>");

    // 6. Binary blob -> never inlined; presigned URL + attachment + nosniff
    const binBlob = await request(app).get(
      "/api/v1/repos/alice/web-app/blob/main/assets/logo.bin"
    );
    expect(binBlob.status).toBe(200);
    expect(binBlob.headers["x-content-type-options"]).toBe("nosniff");
    expect(binBlob.headers["content-disposition"]).toContain("attachment");
    expect(binBlob.body.mode).toBe("presigned");
    expect(binBlob.body.binary).toBe(true);
    const binFetch = await fetch(binBlob.body.getUrl);
    expect(binFetch.status).toBe(200);
    expect(binFetch.headers.get("content-disposition")).toContain("attachment");
    expect(Buffer.from(await binFetch.arrayBuffer())).toEqual(
      Buffer.from([0x00, 0xff, 0x01, 0x02])
    );

    // 7. Oversize > 1 MB text blob -> presigned URL, not inlined
    const bigBlob = await request(app).get(
      "/api/v1/repos/alice/web-app/blob/main/src/big.txt"
    );
    expect(bigBlob.status).toBe(200);
    expect(bigBlob.headers["content-disposition"]).toContain("attachment");
    expect(bigBlob.body.mode).toBe("presigned");

    // 8. Forced ?download=1 on small text file -> presigned URL + attachment
    const dlText = await request(app).get(
      "/api/v1/repos/alice/web-app/blob/main/README.md?download=1"
    );
    expect(dlText.status).toBe(200);
    expect(dlText.headers["content-disposition"]).toContain("attachment");
    expect(dlText.body.mode).toBe("presigned");

    // 9. Compare diff (c1...main): added, removed, text diff for README.md, binary-only for logo.bin
    const cmpRes = await request(app).get(
      `/api/v1/repos/alice/web-app/compare/${c1.payload.hash}...main`
    );
    expect(cmpRes.status).toBe(200);
    expect(cmpRes.body.added.map((a: { path: string }) => a.path)).toEqual([
      "src/big.txt",
      "src/new.ts",
    ]);
    expect(cmpRes.body.removed.map((r: { path: string }) => r.path)).toEqual([
      "remove-me.txt",
    ]);

    const readmeMod = cmpRes.body.modified.find(
      (m: { path: string }) => m.path === "README.md"
    );
    expect(readmeMod.binary).toBe(false);
    expect(readmeMod.additions).toBe(2);
    expect(readmeMod.deletions).toBe(1);
    expect(readmeMod.lines).toEqual(
      expect.arrayContaining([
        { type: "del", line: "# App v1" },
        { type: "add", line: "# App v2" },
        { type: "add", line: "extra line" },
      ])
    );

    const binMod = cmpRes.body.modified.find(
      (m: { path: string }) => m.path === "assets/logo.bin"
    );
    expect(binMod.binary).toBe(true);
    expect(binMod.lines).toEqual([]);
    expect(buildBlobObjectKey(publicRepoId, c1.payload.hash)).toContain(publicRepoId);
  });

  it("masks private repos as 404 to non-members and rejects hostile paths on tree/blob routes", async () => {
    const c1 = makeCommit({
      files: [{ path: "secret.txt", content: "classified" }],
      parents: [],
      message: "Private init",
      timestampSeconds: 1700000500,
    });
    await pushCommitsToRepo({
      app,
      token: aliceToken,
      owner: "alice",
      repoName: "secret-app",
      branch: "main",
      expectedOldHead: null,
      commits: [c1],
    });

    // Private repo accessible via repo:read PAT for owner
    expect(
      (
        await request(app)
          .get("/api/v1/repos/alice/secret-app/blob/main/secret.txt")
          .set("Authorization", `Bearer ${readPat}`)
      ).status
    ).toBe(200);

    // Anonymous and Bob (outsider) both get 404 across all read routes
    for (const url of [
      "/api/v1/repos/alice/secret-app/branches",
      "/api/v1/repos/alice/secret-app/commits",
      `/api/v1/repos/alice/secret-app/commits/${c1.payload.hash}`,
      "/api/v1/repos/alice/secret-app/tree/main",
      "/api/v1/repos/alice/secret-app/blob/main/secret.txt",
      `/api/v1/repos/alice/secret-app/compare/${c1.payload.hash}...main`,
    ]) {
      expect((await request(app).get(url)).status).toBe(404);
      expect(
        (await request(app).get(url).set("Authorization", `Bearer ${bobToken}`)).status
      ).toBe(404);
    }

    // Hostile paths on public repo (setup a commit on web-app first)
    await pushCommitsToRepo({
      app,
      token: aliceToken,
      owner: "alice",
      repoName: "web-app",
      branch: "main",
      expectedOldHead: null,
      commits: [c1],
    });

    for (const hostile of [
      "/api/v1/repos/alice/web-app/tree/main/%2e%2e/etc",
      "/api/v1/repos/alice/web-app/blob/main/%2e%2e%2fsecret",
      "/api/v1/repos/alice/web-app/blob/main/.reposphere/config.json",
      "/api/v1/repos/alice/web-app/blob/main/bad%00file.txt",
      "/api/v1/repos/alice/web-app/tree/main/dir%5cfile",
    ]) {
      const res = await request(app).get(hostile);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("INVALID_PATH");
    }
  });
});
