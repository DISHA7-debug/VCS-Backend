import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { hashBlob, hashCommit, hashTree, type TreeEntry } from "@reposphere/core";
import { createApp } from "../app";
import { UserModel } from "../db/models/User";
import { hashPassword } from "../modules/auth/password";
import { signAccessToken } from "../modules/auth/tokens";

export const DEMO_USERNAME = "reposphere-demo";
export const DEMO_EMAIL = "demo@reposphere.local";

export interface DemoCommitSpec {
  message: string;
  timestampSeconds: number;
  files: Array<{ path: string; content: string; mode?: "100644" | "100755" }>;
}

export interface DemoRepoSpec {
  name: string;
  description: string;
  topics: string[];
  commits: DemoCommitSpec[];
  issues: Array<{ title: string; body: string; labels?: string[]; close?: boolean }>;
}

export interface SeedDemoRepoReport {
  name: string;
  status: "created" | "skipped";
  commitsPushed: number;
  headHash: string | null;
}

export interface SeedDemoSummary {
  username: string;
  userCreated: boolean;
  repos: SeedDemoRepoReport[];
  issuesCreated: number;
}

export const DEMO_REPO_SPECS: readonly DemoRepoSpec[] = [
  {
    name: "core-hash",
    description:
      "Deterministic SHA-256 blob, UTF-8 sorted tree, and canonical commit hashing in TypeScript.",
    topics: ["sha256", "merkle-tree", "typescript"],
    commits: [
      {
        message: "feat: initial blob and canonical tree hasher",
        timestampSeconds: 1733800000,
        files: [
          {
            path: "README.md",
            content:
              "# core-hash\n\nDeterministic content-addressed object hashing shared by CLI and API.\n\n## Guarantees\n- Byte-sorted UTF-8 trees\n- Mode whitelist: `100644` and `100755`\n",
          },
          {
            path: "package.json",
            content:
              '{\n  "name": "@reposphere-demo/core-hash",\n  "version": "0.1.0",\n  "type": "module"\n}\n',
          },
          {
            path: "src/hash.ts",
            content:
              'import crypto from "node:crypto";\n\nexport function hashBlob(data: Buffer | string): string {\n  return crypto.createHash("sha256").update(data).digest("hex");\n}\n\nexport function sortPaths(paths: string[]): string[] {\n  return [...paths].sort();\n}\n',
          },
        ],
      },
      {
        message: "fix: sort tree entries by raw UTF-8 bytes and add verification helper",
        timestampSeconds: 1733886400,
        files: [
          {
            path: "README.md",
            content:
              "# core-hash\n\nDeterministic content-addressed object hashing shared by CLI and API.\n\n## Guarantees\n- Raw UTF-8 byte-ordered trees (`Buffer.compare`)\n- Mode whitelist: `100644` and `100755`\n- End-to-end SHA-256 digest verification on download\n",
          },
          {
            path: "package.json",
            content:
              '{\n  "name": "@reposphere-demo/core-hash",\n  "version": "0.2.0",\n  "type": "module"\n}\n',
          },
          {
            path: "src/hash.ts",
            content:
              'import crypto from "node:crypto";\n\nexport function hashBlob(data: Buffer | string): string {\n  return crypto.createHash("sha256").update(data).digest("hex");\n}\n\nexport function sortPaths(paths: readonly string[]): string[] {\n  return [...paths].sort((a, b) =>\n    Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))\n  );\n}\n',
          },
          {
            path: "src/verify.ts",
            content:
              'import { hashBlob } from "./hash";\n\nexport function verifyDigest(payload: Buffer, expectedHex: string): boolean {\n  return hashBlob(payload) === expectedHex;\n}\n',
          },
        ],
      },
    ],
    issues: [
      {
        title: "Add NFC/NFD case-folding collision test vectors",
        body: "Verify `detectTreeCollisions` flags mixed normalization forms on macOS working trees without rejecting valid server trees.",
        labels: ["testing", "cross-platform"],
      },
      {
        title: "Enforce raw Buffer.compare order instead of localeCompare",
        body: "Tracked and fixed in commit `fix: sort tree entries by raw UTF-8 bytes`.",
        labels: ["bug"],
        close: true,
      },
    ],
  },
  {
    name: "edge-cache",
    description:
      "Presigned object transfer client and strict SHA-256 checksum header verification utilities.",
    topics: ["s3", "storage", "checksums"],
    commits: [
      {
        message: "feat: presigned PUT upload client with SHA-256 checksum header",
        timestampSeconds: 1733820000,
        files: [
          {
            path: "README.md",
            content:
              "# edge-cache\n\nDirect-to-object-store transfer helpers with strict length and checksum verification.\n",
          },
          {
            path: "src/uploader.ts",
            content:
              'export async function uploadSignedBlob(url: string, body: Buffer, headers: Record<string, string>) {\n  const res = await fetch(url, { method: "PUT", headers, body: new Uint8Array(body) });\n  if (!res.ok) throw new Error(`Upload failed: ${res.status}`);\n}\n',
          },
        ],
      },
      {
        message: "feat: add bounded exponential backoff retry for transient 5xx responses",
        timestampSeconds: 1733900000,
        files: [
          {
            path: "README.md",
            content:
              "# edge-cache\n\nDirect-to-object-store transfer helpers with strict length and checksum verification.\n",
          },
          {
            path: "src/uploader.ts",
            content:
              'export async function uploadSignedBlob(url: string, body: Buffer, headers: Record<string, string>, retries = 2) {\n  for (let attempt = 0; attempt <= retries; attempt++) {\n    const res = await fetch(url, { method: "PUT", headers, body: new Uint8Array(body) });\n    if (res.ok) return;\n    if (res.status < 500 || attempt === retries) throw new Error(`Upload failed: ${res.status}`);\n    await new Promise((r) => setTimeout(r, 150 * 2 ** attempt));\n  }\n}\n',
          },
          {
            path: "src/policy.ts",
            content:
              "export const PRESIGN_MAX_TTL_SECONDS = 600;\nexport const MAX_BATCH_HASHES = 200;\n",
          },
        ],
      },
    ],
    issues: [
      {
        title: "Verify Content-Disposition attachment header on binary object downloads",
        body: "Ensure non-text objects always force attachment download with nosniff.",
        labels: ["security"],
      },
    ],
  },
  {
    name: "amber-kit",
    description:
      "WCAG AA dark-first obsidian and amber tokens with keyboard-accessible React primitives.",
    topics: ["design-system", "wcag-aa", "accessibility"],
    commits: [
      {
        message: "chore: bootstrap obsidian and amber CSS tokens",
        timestampSeconds: 1733840000,
        files: [
          {
            path: "README.md",
            content:
              "# amber-kit\n\nCalm, high-contrast developer tokens and accessible UI primitives.\n",
          },
          {
            path: "tokens.css",
            content:
              ":root {\n  --rs-bg-canvas: #0B0B0D;\n  --rs-bg-surface: #131316;\n  --rs-accent: #F5A524;\n  --rs-accent-text: #1A1203;\n}\n",
          },
        ],
      },
      {
        message: "feat: add mirrored warm light tokens and verified focus ring contrast",
        timestampSeconds: 1733920000,
        files: [
          {
            path: "README.md",
            content:
              "# amber-kit\n\nCalm, high-contrast developer tokens and accessible UI primitives.\n",
          },
          {
            path: "tokens.css",
            content:
              ':root, [data-theme="dark"] {\n  --rs-bg-canvas: #0B0B0D;\n  --rs-bg-surface: #131316;\n  --rs-accent: #F5A524;\n  --rs-accent-text: #1A1203;\n  --rs-border-focus: #F5A524;\n}\n\n[data-theme="light"] {\n  --rs-bg-canvas: #FAF9F7;\n  --rs-bg-surface: #FFFFFF;\n  --rs-accent: #F5A524;\n  --rs-accent-text: #1A1203;\n  --rs-border-focus: #9A4208;\n}\n',
          },
        ],
      },
    ],
    issues: [],
  },
];

export function assertSeedAllowed(
  nodeEnv: string | undefined = process.env.NODE_ENV,
  allowProduction = false
): void {
  if ((nodeEnv || "development") === "production" && !allowProduction) {
    throw new Error(
      "Refusing to run demo seed in production. Pass --allow-production or set ALLOW_PRODUCTION_SEED=true to override."
    );
  }
}

function buildCoreCommit(spec: DemoCommitSpec, parents: string[]) {
  const blobs = new Map<string, Buffer>();
  const tree: TreeEntry[] = spec.files.map((file) => {
    const buf = Buffer.from(file.content, "utf8");
    const hash = hashBlob(buf);
    blobs.set(hash, buf);
    return {
      mode: file.mode ?? "100644",
      path: file.path,
      blob: hash,
      size: buf.byteLength,
    };
  });

  const treeHash = hashTree(tree);
  const author = {
    name: "RepoSphere Demo",
    email: DEMO_EMAIL,
    timestampSeconds: spec.timestampSeconds,
  };
  const hash = hashCommit({
    treeHash,
    parents,
    authorName: author.name,
    authorEmail: author.email,
    timestampSeconds: author.timestampSeconds,
    message: spec.message,
  });

  return {
    payload: {
      hash,
      parents,
      treeHash,
      tree,
      author,
      message: spec.message,
    },
    blobs,
  };
}

async function apiJson<T>(
  baseUrl: string,
  token: string,
  method: string,
  routePath: string,
  body?: unknown
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? (JSON.parse(text) as T) : ({} as T);
  return { status: res.status, data };
}

export async function runSeedDemo(
  options: { allowProduction?: boolean } = {}
): Promise<SeedDemoSummary> {
  assertSeedAllowed(process.env.NODE_ENV, options.allowProduction ?? false);

  let userCreated = false;
  let user = await UserModel.findOne({ username: DEMO_USERNAME });
  if (!user) {
    // Random throwaway password so no shared credential exists or is exposed
    const randomPasswordHash = await hashPassword(crypto.randomBytes(24).toString("hex"));
    user = await UserModel.create({
      username: DEMO_USERNAME,
      email: DEMO_EMAIL,
      passwordHash: randomPasswordHash,
      emailVerified: true,
      role: "user",
      bio: "Curated public repositories demonstrating SHA-256 content-addressed storage and verified commits.",
    });
    userCreated = true;
  } else if (!user.emailVerified) {
    user.emailVerified = true;
    await user.save();
  }

  const accessToken = signAccessToken({
    userId: String(user._id),
    role: user.role,
    tokenVersion: user.tokenVersion,
  });

  const app = createApp({ rateLimitEnabled: false });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const reposReport: SeedDemoRepoReport[] = [];
  let issuesCreated = 0;

  interface PushInitResponse {
    pushId: string;
    missingBlobs: Array<{
      hash: string;
      size: number;
      putUrl: string;
      requiredHeaders: Record<string, string>;
    }>;
  }

  interface PushFinalizeResponse {
    head: string;
  }

  try {
    for (const spec of DEMO_REPO_SPECS) {
      const existing = await apiJson<{ name?: string }>(
        baseUrl,
        accessToken,
        "GET",
        `/api/v1/repos/${DEMO_USERNAME}/${spec.name}`
      );

      if (existing.status === 200) {
        const commitsRes = await apiJson<{ items?: Array<{ hash: string }> }>(
          baseUrl,
          accessToken,
          "GET",
          `/api/v1/repos/${DEMO_USERNAME}/${spec.name}/commits?limit=1`
        );
        reposReport.push({
          name: spec.name,
          status: "skipped",
          commitsPushed: 0,
          headHash: commitsRes.data.items?.[0]?.hash ?? null,
        });
        continue;
      }

      if (existing.status !== 404) {
        throw new Error(`Unexpected GET /repos status for ${spec.name}: ${existing.status}`);
      }

      const created = await apiJson<{ id?: string; error?: { message: string } }>(
        baseUrl,
        accessToken,
        "POST",
        "/api/v1/repos",
        {
          name: spec.name,
          description: spec.description,
          visibility: "public",
          topics: spec.topics,
        }
      );
      if (created.status !== 201) {
        throw new Error(
          `Failed to create demo repository ${spec.name}: ${created.status} ${JSON.stringify(created.data)}`
        );
      }

      let expectedOldHead: string | null = null;
      let commitsPushed = 0;

      for (const commitSpec of spec.commits) {
        const parents = expectedOldHead ? [expectedOldHead] : [];
        const built = buildCoreCommit(commitSpec, parents);
        const manifestBlobs = built.payload.tree.map((entry) => ({
          hash: entry.blob,
          size: entry.size,
        }));

        const initRes: { status: number; data: PushInitResponse } = await apiJson<PushInitResponse>(
          baseUrl,
          accessToken,
          "POST",
          `/api/v1/repos/${DEMO_USERNAME}/${spec.name}/push/init`,
          {
            branch: "main",
            expectedOldHead,
            newHead: built.payload.hash,
            commits: [built.payload],
            blobs: manifestBlobs,
          }
        );

        if (initRes.status !== 200) {
          throw new Error(
            `push/init failed for ${spec.name}: ${initRes.status} ${JSON.stringify(initRes.data)}`
          );
        }

        for (const target of initRes.data.missingBlobs) {
          const buf = built.blobs.get(target.hash);
          if (!buf) {
            throw new Error(`Missing local blob buffer for ${target.hash}`);
          }
          const uploadRes = await fetch(target.putUrl, {
            method: "PUT",
            headers: target.requiredHeaders,
            body: new Uint8Array(buf),
          });
          if (!uploadRes.ok) {
            throw new Error(
              `Presigned blob upload failed (${uploadRes.status}) for ${target.hash}`
            );
          }
        }

        const finalizeRes: { status: number; data: PushFinalizeResponse } =
          await apiJson<PushFinalizeResponse>(
            baseUrl,
            accessToken,
            "POST",
            `/api/v1/repos/${DEMO_USERNAME}/${spec.name}/push/finalize`,
            {
              pushId: initRes.data.pushId,
              branch: "main",
              expectedOldHead,
              newHead: built.payload.hash,
              commits: [built.payload],
            }
          );

        if (finalizeRes.status !== 200) {
          throw new Error(
            `push/finalize failed for ${spec.name}: ${finalizeRes.status} ${JSON.stringify(finalizeRes.data)}`
          );
        }

        expectedOldHead = finalizeRes.data.head;
        commitsPushed += 1;
      }

      for (const issueSpec of spec.issues) {
        const issueRes = await apiJson<{ number: number }>(
          baseUrl,
          accessToken,
          "POST",
          `/api/v1/repos/${DEMO_USERNAME}/${spec.name}/issues`,
          {
            title: issueSpec.title,
            body: issueSpec.body,
            labels: issueSpec.labels,
          }
        );
        if (issueRes.status !== 201) {
          throw new Error(`Issue creation failed for ${spec.name}: ${issueRes.status}`);
        }
        issuesCreated += 1;

        if (issueSpec.close) {
          await apiJson(
            baseUrl,
            accessToken,
            "PATCH",
            `/api/v1/repos/${DEMO_USERNAME}/${spec.name}/issues/${issueRes.data.number}`,
            { state: "closed" }
          );
        }
      }

      reposReport.push({
        name: spec.name,
        status: "created",
        commitsPushed,
        headHash: expectedOldHead,
      });
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }

  return {
    username: DEMO_USERNAME,
    userCreated,
    repos: reposReport,
    issuesCreated,
  };
}
