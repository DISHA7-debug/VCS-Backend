import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createApp } from "../../src/app";
import { connectDatabase, disconnectDatabase } from "../../src/db/connection";
import { ensureAllDatabaseIndexes } from "../../src/db/ensureIndexes";
import { CommitModel } from "../../src/db/models/Commit";
import { IssueModel } from "../../src/db/models/Issue";
import { RepositoryModel } from "../../src/db/models/Repository";
import { UserModel } from "../../src/db/models/User";
import { closeRedisClient, initRedisClient, pingRedis } from "../../src/services/cache/redis";

const PERF_MONGO_URI =
  process.env.PERF_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_perf_bench";
const PERF_REDIS_URL = process.env.PERF_REDIS_URL || "redis://127.0.0.1:6379";

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx]!;
}

async function benchEndpoint(
  url: string,
  concurrency: number,
  totalRequests: number
): Promise<{
  totalRequests: number;
  concurrency: number;
  errorCount: number;
  rps: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}> {
  const latencies: number[] = [];
  let errorCount = 0;
  let nextIdx = 0;
  const startedAll = performance.now();

  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= totalRequests) break;
      const t0 = performance.now();
      try {
        const res = await fetch(url);
        await res.arrayBuffer();
        if (!res.ok) errorCount += 1;
      } catch {
        errorCount += 1;
      }
      latencies.push(performance.now() - t0);
    }
  });

  await Promise.all(workers);
  const elapsedSec = (performance.now() - startedAll) / 1000;
  latencies.sort((a, b) => a - b);

  return {
    totalRequests,
    concurrency,
    errorCount,
    rps: Math.round(totalRequests / Math.max(elapsedSec, 0.001)),
    p50Ms: Number(percentile(latencies, 50).toFixed(2)),
    p95Ms: Number(percentile(latencies, 95).toFixed(2)),
    p99Ms: Number(percentile(latencies, 99).toFixed(2)),
  };
}

async function main(): Promise<void> {
  process.env.NODE_ENV = "test";
  await connectDatabase(PERF_MONGO_URI);

  await Promise.all([
    UserModel.deleteMany({}),
    RepositoryModel.deleteMany({}),
    IssueModel.deleteMany({}),
    CommitModel.deleteMany({}),
  ]);
  await ensureAllDatabaseIndexes();

  const user = await UserModel.create({
    username: "perfuser",
    email: "perf@example.com",
    passwordHash: "not-used",
    emailVerified: true,
    bio: "Performance benchmark fixture account",
  });

  const repos = await RepositoryModel.insertMany(
    Array.from({ length: 40 }, (_, i) => ({
      owner: user._id,
      name: `demo-repo-${i}`,
      nameLower: `demo-repo-${i}`,
      description: `Synthetic benchmark repository ${i}`,
      visibility: i % 5 === 0 ? "private" : "public",
      defaultBranch: "main",
      starCount: 40 - i,
    }))
  );

  const primaryRepo = repos[1]!;
  await IssueModel.insertMany(
    Array.from({ length: 30 }, (_, i) => ({
      repo: primaryRepo._id,
      number: i + 1,
      author: user._id,
      title: `Benchmark issue ${i + 1}`,
      body: "Issue payload",
      state: i % 3 === 0 ? "closed" : "open",
    }))
  );

  // Run explain("executionStats") on hot indexed queries
  const exploreExplain = (await RepositoryModel.find({ visibility: "public" })
    .sort({ createdAt: -1, _id: -1 })
    .limit(20)
    .explain("executionStats")) as {
    executionStats?: {
      executionSuccess?: boolean;
      nReturned?: number;
      totalDocsExamined?: number;
      totalKeysExamined?: number;
      executionTimeMillis?: number;
    };
    queryPlanner?: { winningPlan?: Record<string, unknown> };
  };

  function findIndexStage(node: unknown): { stage?: string; indexName?: string } | null {
    if (!node || typeof node !== "object") return null;
    const rec = node as Record<string, unknown>;
    if (rec.stage === "IXSCAN" || rec.stage === "COLLSCAN") {
      return {
        stage: String(rec.stage),
        indexName: typeof rec.indexName === "string" ? rec.indexName : undefined,
      };
    }
    return findIndexStage(rec.inputStage);
  }

  const issueExplain = (await IssueModel.find({ repo: primaryRepo._id, state: "open" })
    .sort({ number: -1 })
    .limit(20)
    .explain("executionStats")) as typeof exploreExplain;

  const app = createApp({
    rateLimitEnabled: false,
    checkStorageReady: async () => true,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind ephemeral benchmark port");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;

  // Pass 1: without Redis cache
  await closeRedisClient();
  const healthUncached = await benchEndpoint(`${baseUrl}/healthz`, 20, 200);
  const exploreUncached = await benchEndpoint(
    `${baseUrl}/api/v1/repos?limit=20&sort=recent`,
    20,
    200
  );
  const searchBench = await benchEndpoint(
    `${baseUrl}/api/v1/search?q=demo&type=all&limit=10`,
    20,
    200
  );

  // Pass 2: with Redis cache enabled
  initRedisClient(PERF_REDIS_URL);
  const redisPing = await pingRedis(2000);
  let exploreCached: Awaited<ReturnType<typeof benchEndpoint>> | null = null;
  if (redisPing.ready) {
    // Prime cache once before steady-state benchmark
    await fetch(`${baseUrl}/api/v1/repos?limit=20&sort=recent`);
    exploreCached = await benchEndpoint(`${baseUrl}/api/v1/repos?limit=20&sort=recent`, 20, 200);
  }

  server.close();
  await closeRedisClient();
  await Promise.all([
    UserModel.deleteMany({}),
    RepositoryModel.deleteMany({}),
    IssueModel.deleteMany({}),
    CommitModel.deleteMany({}),
  ]);
  await disconnectDatabase();

  const exploreIx = findIndexStage(exploreExplain.queryPlanner?.winningPlan);
  const issueIx = findIndexStage(issueExplain.queryPlanner?.winningPlan);

  const md = `# Phase 4 Performance & Index Verification Report

Measured locally on ${new Date().toISOString().slice(0, 10)} against Node ${process.version}, MongoDB (localhost:27017), and Redis (localhost:6379) using \`npx tsx docs/perf/run-benchmark.ts\` (in-process HTTP server, 20 concurrent workers, 200 requests per endpoint, rate limiters bypassed for throughput measurement).

> For external load testing against a running deployment or container, use \`k6 run docs/perf/k6-smoke.js\`.

## Endpoint Throughput & Latency

| Endpoint / Mode | Requests | Concurrency | Errors | RPS | p50 (ms) | p95 (ms) | p99 (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| \`GET /healthz\` | ${healthUncached.totalRequests} | ${healthUncached.concurrency} | ${healthUncached.errorCount} | ${healthUncached.rps} | ${healthUncached.p50Ms} | ${healthUncached.p95Ms} | ${healthUncached.p99Ms} |
| \`GET /api/v1/repos?limit=20\` (MongoDB only) | ${exploreUncached.totalRequests} | ${exploreUncached.concurrency} | ${exploreUncached.errorCount} | ${exploreUncached.rps} | ${exploreUncached.p50Ms} | ${exploreUncached.p95Ms} | ${exploreUncached.p99Ms} |
${
  exploreCached
    ? `| \`GET /api/v1/repos?limit=20\` (Redis read-through) | ${exploreCached.totalRequests} | ${exploreCached.concurrency} | ${exploreCached.errorCount} | ${exploreCached.rps} | ${exploreCached.p50Ms} | ${exploreCached.p95Ms} | ${exploreCached.p99Ms} |`
    : "| `GET /api/v1/repos?limit=20` (Redis read-through) | skipped (Redis unavailable) | - | - | - | - | - | - |"
}
| \`GET /api/v1/search?q=demo&type=all\` | ${searchBench.totalRequests} | ${searchBench.concurrency} | ${searchBench.errorCount} | ${searchBench.rps} | ${searchBench.p50Ms} | ${searchBench.p95Ms} | ${searchBench.p99Ms} |

## MongoDB Query Plan Verification (\`.explain("executionStats")\`)

- **Public Explore list (\`{ visibility: "public" }\` sorted by \`{ createdAt: -1, _id: -1 }\`):**
  - Scan stage: \`${exploreIx?.stage ?? "unknown"}\` (index: \`${exploreIx?.indexName ?? "n/a"}\`)
  - \`nReturned\`: ${exploreExplain.executionStats?.nReturned ?? "n/a"}, \`totalDocsExamined\`: ${exploreExplain.executionStats?.totalDocsExamined ?? "n/a"}, \`totalKeysExamined\`: ${exploreExplain.executionStats?.totalKeysExamined ?? "n/a"}, \`executionTimeMillis\`: ${exploreExplain.executionStats?.executionTimeMillis ?? "n/a"}ms
- **Open Issues list (\`{ repo, state: "open" }\` sorted by \`{ number: -1 }\`):**
  - Scan stage: \`${issueIx?.stage ?? "unknown"}\` (index: \`${issueIx?.indexName ?? "n/a"}\`)
  - \`nReturned\`: ${issueExplain.executionStats?.nReturned ?? "n/a"}, \`totalDocsExamined\`: ${issueExplain.executionStats?.totalDocsExamined ?? "n/a"}, \`totalKeysExamined\`: ${issueExplain.executionStats?.totalKeysExamined ?? "n/a"}, \`executionTimeMillis\`: ${issueExplain.executionStats?.executionTimeMillis ?? "n/a"}ms
`;

  const reportPath = path.resolve(process.cwd(), "docs/perf/REPORT.md");
  fs.writeFileSync(reportPath, md, "utf8");
  process.stdout.write(md);
}

void main();
