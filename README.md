# RepoSphere Backend & CLI

[![CI](https://github.com/DISHA7-debug/VCS-Backend/actions/workflows/ci.yml/badge.svg)](https://github.com/DISHA7-debug/VCS-Backend/actions/workflows/ci.yml)
[![Docker GHCR](https://github.com/DISHA7-debug/VCS-Backend/actions/workflows/docker-ghcr.yml/badge.svg)](https://github.com/DISHA7-debug/VCS-Backend/actions/workflows/docker-ghcr.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-amber.svg)](./LICENSE)

**A content-addressed, Git-inspired version control backend and CLI engineered with TypeScript, Express 5, MongoDB, Redis, BullMQ, Socket.IO, and pluggable direct-to-object-storage transfers.**

RepoSphere stores every blob, byte-sorted directory tree, and commit deterministically via SHA-256 across both CLI (`@disha7-debug/reposphere`) and server (`@reposphere/core`), offloads binary object transfers directly to Azure Blob Storage / AWS S3 / Cloudflare R2 / MinIO via time-limited signed URLs, and updates branch pointers atomically using Compare-and-Swap (`expectedOldHead`) in MongoDB.

---

## Live Links & Companion Repository

- **Web Application:** [vcs-frontend-five.vercel.app](https://vcs-frontend-five.vercel.app)
- **Production API Origin:** [ca-reposphere-api.yellowbeach-06877e84.eastasia.azurecontainerapps.io](https://ca-reposphere-api.yellowbeach-06877e84.eastasia.azurecontainerapps.io)
- **Interactive API Docs:** `/docs` (Swagger UI) & `/docs/openapi.json` (OpenAPI 3.0.3)
- **Frontend Repository:** [DISHA7-debug/VCS-Frontend](https://github.com/DISHA7-debug/VCS-Frontend)

---

## Table of Contents

- [Core Capabilities](#core-capabilities)
- [System Architecture](#system-architecture)
- [Data Model](#data-model)
- [CLI Quick Reference](#cli-quick-reference)
- [API Overview](#api-overview)
- [Design Choices & Trade-Offs](#design-choices--trade-offs)
- [Security Architecture](#security-architecture)
- [Performance & Quality Verification](#performance--quality-verification)
- [Local Quickstart](#local-quickstart)
- [Environment Configuration](#environment-configuration)
- [Project Structure](#project-structure)
- [Roadmap](#roadmap)
- [Contributing, Security & License](#contributing-security--license)

---

## Core Capabilities

- **Content-Addressed VCS Engine (`@reposphere/core`):** Identical SHA-256 hashing across CLI and backend for blobs, raw-UTF-8 byte-sorted trees, and canonical commits, with server-side hash recomputation and path-traversal validation.
- **Direct Presigned Object Transfers:** Two-phase push (`push/init` -> direct storage PUT -> `push/finalize`) deduplicates blobs per repository, reserves user and repo storage quotas atomically, and streams nothing through Node.js API memory.
- **Atomic Branch & Pull Request Merges:** Compare-and-Swap branch updates (`expectedOldHead`) prevent lost updates under concurrent pushes and power fast-forward Pull Request merges cleanly via ancestry walks.
- **Authentication & Access Control:** `15m` in-memory JWTs, rotating `HttpOnly; SameSite=Lax` refresh token families with race-window tolerance and reuse revocation, scoped HMAC-hashed Personal Access Tokens (`rsp_...`), and `404` resource hiding on private repositories.
- **Collaboration & Real-Time Updates:** Repositories, branches, file trees, inline diffs, issues with labels and threaded comments, stars, user follows, platform search (`/api/v1/search`), contribution heatmaps, and authenticated Socket.IO notifications.
- **Scale & Observability:** Gzip HTTP compression, pooled MongoDB connections, explicit index migrations (`npm run db:indexes`), Redis read-through caching and distributed rate limits with automatic DB/memory fallback, BullMQ worker queues (`src/worker.ts`), `/healthz`, `/readyz`, Prometheus `/metrics`, and optional Sentry capture.

---

## System Architecture

```mermaid
flowchart TB
  Client[Browser SPA / CLI] -->|HTTPS REST & Push Metadata| Proxy[Vercel Same-Origin /api/v1 Proxy]
  Client -->|Authenticated Socket.IO JWT| API
  Proxy --> API[Express 5 TypeScript API]
  Client -->|Direct Presigned / SAS PUT & GET| Store[(Azure Blob / S3 / R2 / MinIO)]

  API -->|Pooled Mongoose + CAS Updates| Mongo[(MongoDB)]
  API -->|Read-Through Cache & Rate Limits| Redis[(Redis 7, Optional)]
  API -->|Async Email & Sweep Jobs| Queue[BullMQ Worker]
  Queue -->|SMTP| Mail[Brevo / Mailpit]
  Queue -->|Orphan Cleanup| Store
```

---

## Data Model

```mermaid
erDiagram
  USER ||--o{ REPOSITORY : owns
  USER ||--o{ REFRESH_TOKEN : holds
  USER ||--o{ PERSONAL_ACCESS_TOKEN : mints
  USER ||--o{ STAR : stars
  USER ||--o{ FOLLOW : follows
  USER ||--o{ NOTIFICATION : receives
  USER ||--o{ ACTIVITY_DAILY : logs
  REPOSITORY ||--o{ BRANCH : has
  REPOSITORY ||--o{ COMMIT : stores
  REPOSITORY ||--o{ REPO_BLOB : tracks
  REPOSITORY ||--o{ PUSH_SESSION : stages
  REPOSITORY ||--o{ ISSUE : contains
  REPOSITORY ||--o{ PULL_REQUEST : contains
  ISSUE ||--o{ ISSUE_COMMENT : has
```

---

## CLI Quick Reference

Built in `cli/` as `@disha7-debug/reposphere`:

```bash
reposphere login --api http://localhost:3002 --token-stdin
reposphere init --remote http://localhost:3002/<owner>/<repo> --branch main
reposphere add README.md src/
reposphere status
reposphere commit -m "feat: initial commit"
reposphere branch feature-branch && reposphere checkout feature-branch
reposphere push main
reposphere pull main
reposphere clone http://localhost:3002/<owner>/<repo> ./target-dir
reposphere log
reposphere diff
```

---

## API Overview

Interactive Swagger UI is served at `/docs` and OpenAPI JSON at `/docs/openapi.json`.

| Domain | Endpoints | Highlights |
| --- | --- | --- |
| **Observability & Docs** | `/healthz`, `/readyz`, `/metrics`, `/docs`, `/docs/openapi.json` | Liveness, Mongo/Storage/Redis readiness, Prometheus exposition |
| **Auth & Sessions** | `/api/v1/auth/*` (`register`, `verify-email`, `login`, `refresh`, `logout`, `logout-all`, `forgot-password`, `reset-password`), `/api/v1/me/sessions` | Argon2id password hashing, rotating refresh cookie families, anti-enumeration notices |
| **Users & PATs** | `/api/v1/me`, `/api/v1/me/tokens`, `/api/v1/users/:username/*` | Quotas, HTTPS avatar URL validation, scoped PATs, followers/following, UTC commit heatmap |
| **Repositories** | `/api/v1/repos`, `/api/v1/repos/:owner/:name/*` | Capped cursor pagination, collaborator ACLs, `star`/`unstargazers`, `404` private repo isolation |
| **VCS Engine** | `.../push/init`, `.../push/finalize`, `.../branches`, `.../tree/:ref`, `.../blob/:ref/*`, `.../commits`, `.../compare/:range` | Direct-to-storage presigned transfers, immutable Redis caching, byte-for-byte clone verification |
| **Issues & Pull Requests** | `.../issues`, `.../issues/:number/comments`, `.../pulls`, `.../pulls/:number/merge` | Labels, comments, fast-forward PR merges with `409 NON_FAST_FORWARD` conflict detection |
| **Search & Realtime** | `/api/v1/search`, `/api/v1/notifications`, Socket.IO | Escaped regex/indexed repo + user search, live `user:<id>` notification rooms |

---

## Design Choices & Trade-Offs

| Layer | Implementation | Rationale & Trade-Off |
| --- | --- | --- |
| **Storage Provider** | Unified `StorageProvider` (`azure` \| `s3` \| `r2` \| `minio`) | Zero API bandwidth bottleneck for blob payloads. Azure Blob SAS cannot enforce upload length in headers, so `push/finalize` verifies size and SHA-256 checksums before committing metadata and releases quota on mismatch. |
| **Database** | MongoDB + Mongoose (`MONGO_AUTO_INDEX=false` in prod) | Atomic single-document CAS (`findOneAndUpdate`) handles branch concurrency without distributed locks; explicit `npm run db:indexes` avoids cold-start index contention. Complex relational analytics would fit PostgreSQL better at larger scale. |
| **Redis & Queues** | Optional `ioredis` + `rate-limit-redis` + BullMQ worker | Single-flight readiness (`ensureRedisReady`) + version-counter invalidation speed hot reads cleanly while failing open cleanly to MongoDB/memory if Redis is omitted or offline. |
| **Auth** | In-memory JWT (`15m`) + `HttpOnly` refresh cookie + `rs_session` hint | Immune to `localStorage` XSS extraction while avoiding unauthenticated startup 401 noise on public pages. |

---

## Security Architecture

- **Credential Isolation:** No tokens in Web Storage; `rsp_` PATs are HMAC-SHA256 hashed (`tokenHash`) and barred (`JWT_REQUIRED`) from creating or revoking other tokens/sessions.
- **Private Repo Non-Enumeration:** Unauthorized requests to private repos and nested trees/commits/blobs/issues/PRs return `404 NOT_FOUND`.
- **Transport & Input Hygiene:** Helmet (`default-src 'none'` on API endpoints, scoped CSP on `/docs`), strict CORS allowlist, trusted-proxy hop validation (`TRUST_PROXY`), operator sanitization, strict zod validation rejecting unknown keys, and CI Gitleaks secret scanning.

---

## Performance & Quality Verification

- **Automated Test Suite (`npm run test:coverage`):** **41 test files / 132 tests passing** (unit vectors, auth rotation/race windows, IDOR matrix, MinIO + Azurite transfers, CLI E2E, social/PRs, Socket.IO, Redis fallback, OpenAPI/Sentry):
  - **Statements:** `85.24%` | **Lines:** `86.47%` | **Functions:** `91.87%` | **Branches:** `69.21%`
- **Production Mode Full-Stack Run (`NODE_ENV=production` + Redis + MinIO + MongoDB + Mailpit + CLI + Playwright):**
  - Warm Redis read latencies: **1.16 ms** Explore (`/api/v1/repos`), **3.64 ms** repo tree, **3.81 ms** inline blob, **3.61 ms** compare diff, **1.72 ms** search, **9.17 ms** fast-forward PR merge (`0` console errors, `0` 5xx responses).
- **Concurrent Throughput Benchmark ([`docs/perf/REPORT.md`](./docs/perf/REPORT.md), 20 workers, 200 reqs/endpoint):**
  - `GET /healthz`: **3,378 RPS** (`p50: 2.74 ms`, `p95: 19.97 ms`)
  - `GET /api/v1/repos?limit=20` (MongoDB only): **1,457 RPS** (`p50: 12.25 ms`, `p95: 22.21 ms`)
  - `GET /api/v1/repos?limit=20` (Redis read-through): **4,420 RPS** (`p50: 4.19 ms`, `p95: 5.96 ms`)
  - MongoDB `.explain("executionStats")`: confirmed `IXSCAN` (`visibility_1_createdAt_-1__id_-1` & `repo_1_number_1`) with `0 ms` DB execution time.
- **Supply Chain:** `npm audit --omit=dev --audit-level=high` passes with **0 vulnerabilities**.

---

## Local Quickstart

Requires **Docker** and **Node.js `26.x`** (`.nvmrc`).

```bash
git clone https://github.com/DISHA7-debug/VCS-Backend.git && cd VCS-Backend
cp .env.example .env                 # set 32+ char JWT_ACCESS_SECRET & REFRESH_TOKEN_PEPPER
docker compose up -d                 # starts MongoDB, MinIO, Redis, Mailpit, and Azurite
npm install && npm run seed:demo -- --allow-demo
npm run dev                          # starts API on http://localhost:3002 (Swagger at /docs)
```

Optional worker and full-stack Compose modes:

```bash
npm run dev:worker                   # BullMQ background email + maintenance worker
docker compose --profile app up -d   # containerized API + worker alongside infra
```

Run checks locally:

```bash
npm run lint && npm run format:check && npm run typecheck && npm run test:coverage && npm run build
```

---

## Environment Configuration

See [`.env.example`](./.env.example) for the complete template. Key groups:

- **Core Server:** `NODE_ENV`, `PORT`, `APP_URL`, `API_URL`, `CORS_ORIGINS`, `TRUST_PROXY`, `COOKIE_DOMAIN`
- **Database:** `MONGODB_URI`, `MONGO_AUTO_INDEX` (`false` recommended in production + run `npm run db:indexes`)
- **Security & Quotas:** `JWT_ACCESS_SECRET`, `REFRESH_TOKEN_PEPPER`, `ACCESS_TOKEN_TTL`, `REFRESH_TOKEN_TTL_DAYS`, `REFRESH_RACE_WINDOW_MS`, `REPO_QUOTA_BYTES`, `USER_QUOTA_BYTES`, `REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS`
- **Object Storage (`STORAGE_PROVIDER`):** `minio` / `s3` / `r2` (`S3_BUCKET`, `S3_REGION`, `S3_ENDPOINT`, AWS credentials) or `azure` (`AZURE_STORAGE_CONTAINER` + `AZURE_STORAGE_ACCOUNT_NAME` via Managed Identity in prod, or `AZURE_STORAGE_CONNECTION_STRING` for local Azurite)
- **Email, Cache & Observability:** `SMTP_URL`, `SES_FROM`, optional `REDIS_URL`, `REDIS_REQUIRED`, `BULLMQ_EMAIL_ENABLED`, `SENTRY_DSN`

---

## Project Structure

```text
├── cli/                     # @disha7-debug/reposphere CLI package + E2E tests
├── packages/core/           # Shared SHA-256 hashing, path checks, canonical tree/commit codec
├── src/
│   ├── config/              # Strict zod env validation, limits, Pino logger
│   ├── db/                  # Pooled connection manager, 17 schemas, explicit index sync
│   ├── jobs/                # Idempotent demo seed & storage orphan cleanup sweep
│   ├── middleware/          # Auth, centralized can() authorize, rateLimit, sanitize, validate
│   ├── modules/             # Auth, Users, Tokens, Repos, Issues, Pulls, VCS, Search, Notifications
│   ├── observability/       # Optional Sentry hook with secret redaction
│   ├── openapi/             # OpenAPI 3.0.3 document powering /docs
│   ├── queues/              # BullMQ queues with inline fallback
│   ├── realtime/            # Authenticated Socket.IO notification broadcaster
│   ├── services/            # Redis cache, Prometheus metrics, MailSender, Storage providers
│   ├── app.ts               # Express app factory (compression, Helmet, metrics, routers)
│   ├── server.ts            # HTTP + Socket.IO entrypoint with graceful shutdown
│   └── worker.ts            # BullMQ worker entrypoint
├── test/                    # Integration, security, storage, CLI, and Phase 3–6 test suites
└── docs/                    # Architecture docs, ADRs, deploy guides, perf benchmarks, interview notes
```

---

## Roadmap

- Publish `@disha7-debug/reposphere` CLI to npm
- Issue assignees and multi-reviewer pull request approvals
- GitHub OAuth account linking

---

## Contributing, Security & License

- **Contributing:** [`CONTRIBUTING.md`](./CONTRIBUTING.md)
- **Security Policy:** [`SECURITY.md`](./SECURITY.md)
- **License:** MIT — [`LICENSE`](./LICENSE)
