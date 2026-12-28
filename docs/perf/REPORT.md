# Phase 4 Performance & Index Verification Report

Measured locally on 2026-12-28 against Node v26.0.0, MongoDB (localhost:27017), and Redis (localhost:6379) using `npx tsx docs/perf/run-benchmark.ts` (in-process HTTP server, 20 concurrent workers, 200 requests per endpoint, rate limiters bypassed for throughput measurement).

> For external load testing against a running deployment or container, use `k6 run docs/perf/k6-smoke.js`.

## Endpoint Throughput & Latency

| Endpoint / Mode | Requests | Concurrency | Errors | RPS | p50 (ms) | p95 (ms) | p99 (ms) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `GET /healthz` | 200 | 20 | 0 | 3378 | 2.74 | 19.97 | 26.4 |
| `GET /api/v1/repos?limit=20` (MongoDB only) | 200 | 20 | 0 | 1457 | 12.25 | 22.21 | 23.89 |
| `GET /api/v1/repos?limit=20` (Redis read-through) | 200 | 20 | 0 | 4420 | 4.19 | 5.96 | 6.97 |
| `GET /api/v1/search?q=demo&type=all` | 200 | 20 | 0 | 1550 | 12.51 | 18.01 | 19.08 |

## MongoDB Query Plan Verification (`.explain("executionStats")`)

- **Public Explore list (`{ visibility: "public" }` sorted by `{ createdAt: -1, _id: -1 }`):**
  - Scan stage: `IXSCAN` (index: `visibility_1_createdAt_-1__id_-1`)
  - `nReturned`: 20, `totalDocsExamined`: 20, `totalKeysExamined`: 20, `executionTimeMillis`: 0ms
- **Open Issues list (`{ repo, state: "open" }` sorted by `{ number: -1 }`):**
  - Scan stage: `IXSCAN` (index: `repo_1_number_1`)
  - `nReturned`: 20, `totalDocsExamined`: 29, `totalKeysExamined`: 29, `executionTimeMillis`: 0ms
