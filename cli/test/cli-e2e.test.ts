import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import mongoose from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app";
import { AuditLogModel } from "../../src/db/models/AuditLog";
import { BranchModel } from "../../src/db/models/Branch";
import { CommitModel } from "../../src/db/models/Commit";
import { PersonalAccessTokenModel } from "../../src/db/models/PersonalAccessToken";
import { PushSessionModel } from "../../src/db/models/PushSession";
import { RepoBlobModel } from "../../src/db/models/RepoBlob";
import { RepositoryModel } from "../../src/db/models/Repository";
import { UserModel } from "../../src/db/models/User";
import { S3StorageProvider, buildRepoObjectsPrefix } from "../../src/services/storage";
import { hashBlob } from "@reposphere/core";
import { performCheckout } from "../src/checkout";
import { validateApiUrl } from "../src/config-store";
import { downloadAndVerifyBlobsInParallel, uploadBlobsInParallel } from "../src/api-client";
import { storeBlobBufferVerified } from "../src/repo-store";
import {
  buildIsolatedBucketName,
  destroyTestBucket,
  ensureTestBucket,
} from "../../test/helpers/minioBucket";

const TEST_MONGO_URI = process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_test";

const MINIO_ENDPOINT = process.env.S3_ENDPOINT || "http://127.0.0.1:9000";
const MINIO_REGION = process.env.S3_REGION || "us-east-1";
const MINIO_BUCKET = buildIsolatedBucketName("cli-e2e");
const MINIO_ACCESS_KEY = process.env.AWS_ACCESS_KEY_ID || "minioadmin";
const MINIO_SECRET_KEY = process.env.AWS_SECRET_ACCESS_KEY || "minioadmin";
const MINIO_CONFIG = {
  endpoint: MINIO_ENDPOINT,
  region: MINIO_REGION,
  accessKeyId: MINIO_ACCESS_KEY,
  secretAccessKey: MINIO_SECRET_KEY,
};

const CLI_BIN = path.resolve(process.cwd(), "cli/dist/cli.js");

function execCli(params: {
  args: string[];
  cwd: string;
  configDir: string;
  env?: Record<string, string | undefined>;
  stdinText?: string;
}): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...params.args], {
      cwd: params.cwd,
      env: {
        ...process.env,
        REPOSPHERE_CONFIG_DIR: params.configDir,
        ...(params.env ?? {}),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ status: code ?? 1, stdout, stderr });
    });

    if (params.stdinText !== undefined) {
      child.stdin.write(params.stdinText);
    }
    child.stdin.end();
  });
}

function snapshotTreeBytes(rootDir: string): Array<{
  relPath: string;
  bytesBase64: string;
  executable: boolean;
}> {
  const results: Array<{
    relPath: string;
    bytesBase64: string;
    executable: boolean;
  }> = [];

  function walk(sub = ""): void {
    const dir = sub ? path.join(rootDir, sub) : rootDir;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".reposphere" || entry.name === ".git" || entry.name === "node_modules") {
        continue;
      }
      const rel = sub ? `${sub}/${entry.name}` : entry.name;
      const full = path.join(rootDir, rel);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        walk(rel);
      } else if (st.isFile()) {
        results.push({
          relPath: rel,
          bytesBase64: fs.readFileSync(full).toString("base64"),
          executable: (st.mode & 0o111) !== 0,
        });
      }
    }
  }

  walk();
  return results.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

describe("Phase 2C: Standalone bundled CLI security, local workflows, and full push/clone/pull E2E", () => {
  const app = createApp({ rateLimitEnabled: false });
  const tempRoots: string[] = [];
  let server: http.Server;
  let apiUrl = "";
  const createdRepoIds: string[] = [];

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

  function makeTempDir(prefix: string): string {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempRoots.push(d);
    return d;
  }

  beforeAll(async () => {
    expect(fs.existsSync(CLI_BIN)).toBe(true);
    process.env.JWT_ACCESS_SECRET = process.env.JWT_ACCESS_SECRET || "x".repeat(32);
    process.env.REFRESH_TOKEN_PEPPER = process.env.REFRESH_TOKEN_PEPPER || "y".repeat(32);
    process.env.S3_ENDPOINT = MINIO_ENDPOINT;
    process.env.S3_BUCKET = MINIO_BUCKET;
    process.env.S3_REGION = MINIO_REGION;
    process.env.AWS_ACCESS_KEY_ID = MINIO_ACCESS_KEY;
    process.env.AWS_SECRET_ACCESS_KEY = MINIO_SECRET_KEY;

    await ensureTestBucket(MINIO_BUCKET, MINIO_CONFIG);

    await mongoose.connect(`${TEST_MONGO_URI}_p2c_cli`);
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address() as AddressInfo;
    apiUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await destroyTestBucket(MINIO_BUCKET, MINIO_CONFIG);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const d of tempRoots) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    for (const repoId of createdRepoIds.splice(0, createdRepoIds.length)) {
      await storage.deletePrefix(buildRepoObjectsPrefix(repoId)).catch(() => undefined);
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
  });

  it("enforces login token hygiene, mode 0600 config outside repo, and HTTPS-except-localhost validation", async () => {
    const configDir = makeTempDir("reposphere-cfg-");
    const workDir = makeTempDir("reposphere-work-");

    // 1. Passing token as CLI argument (--token / -t) must be strictly forbidden
    const flagRes = await execCli({
      args: ["login", "--api", apiUrl, "--token", "rsp_fake_value"],
      cwd: workDir,
      configDir,
    });
    expect(flagRes.status).not.toBe(0);
    expect(flagRes.stderr).toContain("TOKEN_ARG_FORBIDDEN");

    // 2. Non-HTTPS non-localhost URL refused; https:// and localhost allowed
    const badUrlRes = await execCli({
      args: ["login", "--api", "http://insecure.example.com", "--token-stdin"],
      cwd: workDir,
      configDir,
      stdinText: "rsp_dummy_123\n",
    });
    expect(badUrlRes.status).not.toBe(0);
    expect(badUrlRes.stderr).toContain("INSECURE_API_URL");
    expect(validateApiUrl("https://api.reposphere.dev/")).toBe("https://api.reposphere.dev");
    expect(validateApiUrl("http://localhost:3002")).toBe("http://localhost:3002");

    // 3. Login via stdin stores mode 0600 credentials outside repo and never prints the token
    const sampleToken = "rsp_unit_fake_credential_do_not_print";
    const okLogin = await execCli({
      args: ["login", "--api", apiUrl, "--token-stdin"],
      cwd: workDir,
      configDir,
      stdinText: `${sampleToken}\n`,
    });
    expect(okLogin.status).toBe(0);
    expect(okLogin.stdout).not.toContain(sampleToken);
    expect(okLogin.stderr).not.toContain(sampleToken);

    const credFile = path.join(configDir, "credentials.json");
    expect(fs.existsSync(credFile)).toBe(true);
    expect(credFile.startsWith(workDir)).toBe(false);
    if (process.platform !== "win32") {
      expect(fs.statSync(credFile).mode & 0o777).toBe(0o600);
    }
  });

  it("ignores .git/node_modules/secrets with warnings, clears staging after commit, rejects symlinks & >50MB files, and guards checkout", async () => {
    const configDir = makeTempDir("reposphere-cfg-local-");
    const repoDir = makeTempDir("reposphere-local-repo-");

    expect((await execCli({ args: ["init"], cwd: repoDir, configDir })).status).toBe(0);

    // Populate repo files including defaults that MUST be ignored & warned
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Local Test\n");
    fs.writeFileSync(path.join(repoDir, ".env"), "SECRET_KEY=never_commit\n");
    fs.writeFileSync(path.join(repoDir, ".env.example"), "SECRET_KEY=\n");
    fs.writeFileSync(path.join(repoDir, "id_rsa"), "private-key-bytes\n");
    fs.mkdirSync(path.join(repoDir, "node_modules/pkg"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "node_modules/pkg/index.js"), "ignored\n");
    fs.writeFileSync(path.join(repoDir, ".reposphereignore"), "*.log\n");
    fs.writeFileSync(path.join(repoDir, "debug.log"), "noise\n");
    fs.symlinkSync(path.join(repoDir, "README.md"), path.join(repoDir, "link-to-readme"));

    const addRes = await execCli({
      args: ["add", "."],
      cwd: repoDir,
      configDir,
    });
    expect(addRes.status).toBe(0);
    expect(addRes.stderr).toContain("ignoring secret-like file '.env'");
    expect(addRes.stderr).toContain("ignoring secret-like file 'id_rsa'");
    expect(addRes.stderr).toContain("skipping symlink 'link-to-readme'");

    // Explicit add of symlink fails cleanly
    const symErr = await execCli({
      args: ["add", "link-to-readme"],
      cwd: repoDir,
      configDir,
    });
    expect(symErr.status).not.toBe(0);
    expect(symErr.stderr).toContain("SYMLINK_UNSUPPORTED");

    // Commit clears .reposphere/index.json and status reports clean
    const commit1 = await execCli({
      args: [
        "commit",
        "-m",
        "First local commit",
        "--author-name",
        "Dev",
        "--author-email",
        "dev@example.com",
      ],
      cwd: repoDir,
      configDir,
    });
    expect(commit1.status).toBe(0);

    const indexJson = JSON.parse(
      fs.readFileSync(path.join(repoDir, ".reposphere/index.json"), "utf8")
    );
    expect(indexJson.entries).toEqual({});

    const statusClean = await execCli({
      args: ["status"],
      cwd: repoDir,
      configDir,
    });
    expect(statusClean.status).toBe(0);
    expect(statusClean.stdout).toContain("working tree clean");

    // Check 50 MB size limit locally (sparse file via truncateSync uses 0 actual disk blocks!)
    const hugePath = path.join(repoDir, "huge.bin");
    fs.writeFileSync(hugePath, "");
    fs.truncateSync(hugePath, 50 * 1024 * 1024 + 1);
    const hugeRes = await execCli({
      args: ["add", "huge.bin"],
      cwd: repoDir,
      configDir,
    });
    expect(hugeRes.status).not.toBe(0);
    expect(hugeRes.stderr).toContain("FILE_TOO_LARGE");
    fs.unlinkSync(hugePath);

    // Branch + dirty checkout protection
    expect((await execCli({ args: ["branch", "feature"], cwd: repoDir, configDir })).status).toBe(
      0
    );

    // Modify README without committing -> checkout to feature MUST refuse
    fs.writeFileSync(path.join(repoDir, "README.md"), "# Modified locally\n");
    const dirtyCheckout = await execCli({
      args: ["checkout", "feature"],
      cwd: repoDir,
      configDir,
    });
    expect(dirtyCheckout.status).not.toBe(0);
    expect(dirtyCheckout.stderr).toContain("DIRTY_WORKTREE");

    // Diff shows modified lines cleanly
    const diffOut = await execCli({ args: ["diff"], cwd: repoDir, configDir });
    expect(diffOut.status).toBe(0);
    expect(diffOut.stdout).toContain("+# Modified locally");

    // Commit on main then checkout feature (removes new file added on main cleanly)
    await execCli({ args: ["add", "README.md"], cwd: repoDir, configDir });
    await execCli({
      args: ["commit", "-m", "Update README"],
      cwd: repoDir,
      configDir,
    });
    const cleanCheckout = await execCli({
      args: ["checkout", "feature"],
      cwd: repoDir,
      configDir,
    });
    expect(cleanCheckout.status).toBe(0);
    expect(fs.readFileSync(path.join(repoDir, "README.md"), "utf8")).toBe("# Local Test\n");

    // Path traversal guard on checkout helper
    await expect(
      performCheckout({
        repoRoot: repoDir,
        targetTree: [
          {
            path: "../outside.txt",
            mode: "100644",
            blob: "a".repeat(64),
            size: 1,
          },
        ],
        nextHead: { type: "ref", branch: "feature" },
      })
    ).rejects.toThrow();

    // NFC / case-fold collision detection emits warning during checkout
    const colPayload = Buffer.from("collision file\n");
    const colHash = hashBlob(colPayload);
    storeBlobBufferVerified(repoDir, colHash, colPayload);
    const colCheckout = await performCheckout({
      repoRoot: repoDir,
      targetTree: [
        { path: "README.md", mode: "100644", blob: colHash, size: colPayload.byteLength },
        { path: "readme.md", mode: "100644", blob: colHash, size: colPayload.byteLength },
      ],
      nextHead: { type: "ref", branch: "feature" },
    });
    expect(colCheckout.warnings.some((w) => w.includes("collision"))).toBe(true);

    // Download hash verification rejects corrupted blob bytes cleanly
    expect(() => storeBlobBufferVerified(repoDir, "a".repeat(64), Buffer.from("tampered"))).toThrow(
      /Integrity failure/
    );

    // Parallel upload retries transient 503 then succeeds; tampered download fails hash check
    let putAttempts = 0;
    const mockS3Server = http.createServer((req, res) => {
      if (req.method === "PUT") {
        putAttempts++;
        if (putAttempts === 1) {
          res.writeHead(503);
          res.end("retry me");
          return;
        }
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200);
        res.end("corrupted-bytes-from-s3");
      }
    });
    await new Promise<void>((r) => mockS3Server.listen(0, "127.0.0.1", () => r()));
    const mockPort = (mockS3Server.address() as AddressInfo).port;
    try {
      await uploadBlobsInParallel(
        [
          {
            hash: colHash,
            size: colPayload.byteLength,
            putUrl: `http://127.0.0.1:${mockPort}/obj`,
            expiresInSeconds: 600,
            requiredHeaders: { "Content-Type": "application/octet-stream" },
          },
        ],
        () => colPayload
      );
      expect(putAttempts).toBe(2);

      await expect(
        downloadAndVerifyBlobsInParallel(
          [
            {
              hash: colHash,
              sizeBytes: colPayload.byteLength,
              getUrl: `http://127.0.0.1:${mockPort}/obj`,
              expiresInSeconds: 600,
            },
          ],
          () => undefined
        )
      ).rejects.toThrow(/checksum mismatch/i);
    } finally {
      await new Promise<void>((r) => mockS3Server.close(() => r()));
    }

    // Check log output
    const logRes = await execCli({ args: ["log", "-n", "5"], cwd: repoDir, configDir });
    expect(logRes.status).toBe(0);
    expect(logRes.stdout).toContain("First local commit");
  });

  it("completes full E2E: login -> init -> add -> commit -> push -> clone elsewhere -> identical trees -> second push & pull", async () => {
    // Provision user + repo + PAT via backend API
    const reg = await request(app).post("/api/v1/auth/register").send({
      username: "alice",
      email: "alice@example.com",
      password: "Strong!Password2026",
    });
    const jwt = reg.body.accessToken as string;

    const repoCreate = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${jwt}`)
      .send({ name: "e2e-cli-repo", visibility: "public" });
    createdRepoIds.push(repoCreate.body.repository.id as string);

    const patRes = await request(app)
      .post("/api/v1/me/tokens")
      .set("Authorization", `Bearer ${jwt}`)
      .send({ name: "e2e-cli", scopes: ["repo:write"] });
    const pat = patRes.body.token as string;

    const configDir = makeTempDir("reposphere-cfg-e2e-");
    const repoA = makeTempDir("reposphere-repoA-");
    const cloneParent = makeTempDir("reposphere-clone-");
    const repoB = path.join(cloneParent, "e2e-cli-repo");

    // 1. Login via CLI using PAT on stdin
    const loginRes = await execCli({
      args: ["login", "--api", apiUrl, "--token-stdin"],
      cwd: repoA,
      configDir,
      stdinText: `${pat}\n`,
    });
    expect(loginRes.status).toBe(0);

    // 2. Initialize repoA and add nested text, binary, executable script, plus ignored secret
    expect(
      (
        await execCli({
          args: ["init", "--remote", `${apiUrl}/alice/e2e-cli-repo`],
          cwd: repoA,
          configDir,
        })
      ).status
    ).toBe(0);

    fs.writeFileSync(path.join(repoA, "README.md"), "# RepoSphere E2E\n");
    fs.writeFileSync(path.join(repoA, ".reposphereignore"), "*.tmp\n");
    fs.writeFileSync(path.join(repoA, "scratch.tmp"), "ignore me\n");
    fs.writeFileSync(path.join(repoA, ".env"), "TOP_SECRET=do_not_upload\n");

    fs.mkdirSync(path.join(repoA, "src/bin"), { recursive: true });
    fs.writeFileSync(path.join(repoA, "src/app.ts"), "export const hello = 'world';\n");
    fs.writeFileSync(
      path.join(repoA, "src/bin/asset.bin"),
      Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x42])
    );
    const scriptPath = path.join(repoA, "src/bin/run.sh");
    fs.writeFileSync(scriptPath, "#!/bin/sh\necho ok\n");
    fs.chmodSync(scriptPath, 0o755);

    const addRes = await execCli({ args: ["add", "."], cwd: repoA, configDir });
    expect(addRes.status).toBe(0);
    expect(addRes.stderr).toContain(".env");

    const commitRes = await execCli({
      args: [
        "commit",
        "-m",
        "Initial E2E snapshot",
        "--author-name",
        "Alice",
        "--author-email",
        "alice@example.com",
      ],
      cwd: repoA,
      configDir,
    });
    expect(commitRes.status).toBe(0);

    // 3. Push Commit 1 from repoA to backend + MinIO
    const pushRes = await execCli({ args: ["push"], cwd: repoA, configDir });
    expect(pushRes.status).toBe(0);
    expect(pushRes.stdout).toContain("Pushed 1 commit(s)");

    // 4. Clone into repoB elsewhere using remote URL
    const cloneRes = await execCli({
      args: ["clone", `${apiUrl}/alice/e2e-cli-repo`, repoB],
      cwd: cloneParent,
      configDir,
    });
    expect(cloneRes.status).toBe(0);

    // Assert byte-for-byte identical tracked working trees (excluding .env & scratch.tmp)
    const treeA = snapshotTreeBytes(repoA).filter(
      (f) => f.relPath !== ".env" && f.relPath !== "scratch.tmp"
    );
    const treeB = snapshotTreeBytes(repoB);
    expect(treeB).toEqual(treeA);

    // 5. Commit 2 in repoA (update + new file) -> push -> pull in repoB -> verify byte-identical!
    fs.writeFileSync(path.join(repoA, "README.md"), "# RepoSphere E2E v2\n");
    fs.writeFileSync(path.join(repoA, "src/extra.txt"), "incremental pull file\n");
    await execCli({ args: ["add", "."], cwd: repoA, configDir });
    await execCli({
      args: [
        "commit",
        "-m",
        "Second incremental commit",
        "--author-name",
        "Alice",
        "--author-email",
        "alice@example.com",
      ],
      cwd: repoA,
      configDir,
    });

    const push2 = await execCli({ args: ["push"], cwd: repoA, configDir });
    expect(push2.status).toBe(0);

    const pullRes = await execCli({ args: ["pull"], cwd: repoB, configDir });
    expect(pullRes.status).toBe(0);

    const updatedTreeA = snapshotTreeBytes(repoA).filter(
      (f) => f.relPath !== ".env" && f.relPath !== "scratch.tmp"
    );
    const updatedTreeB = snapshotTreeBytes(repoB);
    expect(updatedTreeB).toEqual(updatedTreeA);

    // 6. Diverged histories: repoA pushes C while repoB commits divergent D -> repoB pull refuses & push shows pull-first guidance
    fs.writeFileSync(path.join(repoA, "remote-only.txt"), "remote change\n");
    await execCli({ args: ["add", "remote-only.txt"], cwd: repoA, configDir });
    await execCli({
      args: [
        "commit",
        "-m",
        "Remote branch commit",
        "--author-name",
        "Alice",
        "--author-email",
        "alice@example.com",
      ],
      cwd: repoA,
      configDir,
    });
    expect((await execCli({ args: ["push"], cwd: repoA, configDir })).status).toBe(0);

    fs.writeFileSync(path.join(repoB, "local-diverged.txt"), "local diverged change\n");
    await execCli({ args: ["add", "local-diverged.txt"], cwd: repoB, configDir });
    await execCli({
      args: [
        "commit",
        "-m",
        "Local diverged commit",
        "--author-name",
        "Bob",
        "--author-email",
        "bob@example.com",
      ],
      cwd: repoB,
      configDir,
    });

    const headBefore = fs.readFileSync(path.join(repoB, ".reposphere/refs/heads/main"), "utf8");
    const snapshotBefore = snapshotTreeBytes(repoB);

    const divergedPull = await execCli({ args: ["pull"], cwd: repoB, configDir });
    expect(divergedPull.status).not.toBe(0);
    expect(divergedPull.stderr).toContain("NON_FAST_FORWARD");
    expect(divergedPull.stderr).toContain("diverged");
    expect(fs.readFileSync(path.join(repoB, ".reposphere/refs/heads/main"), "utf8")).toBe(
      headBefore
    );
    expect(snapshotTreeBytes(repoB)).toEqual(snapshotBefore);
    expect(fs.existsSync(path.join(repoB, "remote-only.txt"))).toBe(false);

    const divergedPush = await execCli({ args: ["push"], cwd: repoB, configDir });
    expect(divergedPush.status).not.toBe(0);
    expect(divergedPush.stderr).toContain("NON_FAST_FORWARD");
    expect(divergedPush.stderr.toLowerCase()).toContain("pull");
  });

  it("executes the exact quickstart commands displayed on the Empty Repository page literally", async () => {
    const reg = await request(app).post("/api/v1/auth/register").send({
      username: "alice",
      email: "alice-qs@example.com",
      password: "Strong!Password2026",
    });
    const jwt = reg.body.accessToken as string;

    const repoCreate = await request(app)
      .post("/api/v1/repos")
      .set("Authorization", `Bearer ${jwt}`)
      .send({
        name: "empty-quickstart",
        description: "Verify empty repo UI instructions",
        visibility: "public",
      });
    expect(repoCreate.status).toBe(201);
    createdRepoIds.push(repoCreate.body.repository.id as string);

    const patRes = await request(app)
      .post("/api/v1/me/tokens")
      .set("Authorization", `Bearer ${jwt}`)
      .send({ name: "quickstart-cli", scopes: ["repo:write"] });
    const pat = patRes.body.token as string;

    const freshConfigDir = makeTempDir("rs-quickstart-cfg-");
    const quickRepo = makeTempDir("rs-quickstart-repo-");
    fs.writeFileSync(path.join(quickRepo, "README.md"), "# Empty Quickstart\n");

    const loginRes = await execCli({
      args: ["login", "--api", apiUrl, "--token-stdin"],
      cwd: quickRepo,
      configDir: freshConfigDir,
      stdinText: `${pat}\n`,
    });
    expect(loginRes.status).toBe(0);

    const initRes = await execCli({
      args: ["init", "--remote", `${apiUrl}/alice/empty-quickstart`, "--branch", "main"],
      cwd: quickRepo,
      configDir: freshConfigDir,
    });
    expect(initRes.status).toBe(0);

    const addRes = await execCli({
      args: ["add", "."],
      cwd: quickRepo,
      configDir: freshConfigDir,
    });
    expect(addRes.status).toBe(0);

    const commitRes = await execCli({
      args: ["commit", "-m", "Initial commit"],
      cwd: quickRepo,
      configDir: freshConfigDir,
    });
    expect(commitRes.status).toBe(0);

    const pushRes = await execCli({
      args: ["push"],
      cwd: quickRepo,
      configDir: freshConfigDir,
    });
    expect(pushRes.status).toBe(0);

    const commitsRes = await fetch(
      `${apiUrl}/api/v1/repos/alice/empty-quickstart/commits?branch=main`
    );
    expect(commitsRes.status).toBe(200);
    const commitsBody = (await commitsRes.json()) as { items: Array<{ message: string }> };
    expect(commitsBody.items[0]?.message).toBe("Initial commit");
  });
});
