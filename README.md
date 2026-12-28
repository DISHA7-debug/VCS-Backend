# RepoSphere Backend

![CI](https://github.com/DISHA7-debug/VCS-Backend/actions/workflows/ci.yml/badge.svg)
![Docker GHCR](https://github.com/DISHA7-debug/VCS-Backend/actions/workflows/docker-ghcr.yml/badge.svg)

Content-addressed, Git-inspired version control API built with **TypeScript**, **Node.js**, **Express**, **MongoDB**, **Redis**, **BullMQ**, **Socket.IO**, and pluggable **Azure Blob / AWS S3 / Cloudflare R2 / MinIO** object storage.

---

## Live Links & Interactive API Docs

- **Live Web App (Vercel + Same-Origin `/api/v1` Proxy):** [https://vcs-frontend-five.vercel.app](https://vcs-frontend-five.vercel.app)
- **Live API (Azure Container Apps, East Asia):** [https://ca-reposphere-api.yellowbeach-06877e84.eastasia.azurecontainerapps.io](https://ca-reposphere-api.yellowbeach-06877e84.eastasia.azurecontainerapps.io)
- **API Reference:** `GET /docs` (Swagger UI) and `GET /docs/openapi.json`
- **Frontend Repository:** [DISHA7-debug/VCS-Frontend](https://github.com/DISHA7-debug/VCS-Frontend)

> **Demo Walkthrough:** *Slot reserved for 2–3 minute walkthrough video / terminal CLI recording once final container image revision is deployed.*

---

## Architecture

```mermaid
flowchart TB
  Client[Browser SPA / CLI] -->|HTTPS REST & Presigned Transfer Metadata| Proxy[Vercel Same-Origin /api/v1 Rewrite]
  Client -->|Authenticated Socket.IO JWT| API
  Proxy --> API[Express 5 TypeScript API on Azure Container Apps]
  Client -->|Direct Presigned PUT/GET Blob Bytes| Store[(Azure Blob / S3 / R2 / MinIO)]

  API -->|Mongoose Models & CAS Branch Updates| Mongo[(MongoDB Atlas)]
  API -->|Read-through Cache + Rate Limit Store + Pub/Sub| Redis[(Redis 7)]
  API -->|Enqueue Email & Maintenance Jobs| Queue[BullMQ Worker]
  Queue -->|SMTP Email| Mail[Brevo / Mailpit]
  Queue -->|Finalize / Orphan Sweep| Store
```

## Entity-Relationship Model

```mermaid
erDiagram
  USER ||--o{ REPOSITORY : owns
  USER ||--o{ REFRESH_TOKEN : holds
  USER ||--o{ PERSONAL_ACCESS_TOKEN : mints
  USER ||--o{ STAR : stars
  USER ||--o{ FOLLOW : follows
  USER ||--o{ NOTIFICATION : receives
  USER ||--o{ ACTIVITY_DAILY : records
  REPOSITORY ||--o{ BRANCH : has
  REPOSITORY ||--o{ COMMIT : stores
  REPOSITORY ||--o{ REPO_BLOB : tracks
  REPOSITORY ||--o{ PUSH_SESSION : stages
  REPOSITORY ||--o{ ISSUE : contains
  REPOSITORY ||--o{ PULL_REQUEST : contains
  ISSUE ||--o{ ISSUE_COMMENT : has
```

---

## Tech Stack & Trade-Offs

| Layer | Choice | Why Chosen & Trade-Off |
| --- | --- | --- |
| **Core Engine** | Workspace `@reposphere/core` (SHA-256 blobs, byte-sorted trees, commits) | Shared identically between CLI and server so hashes never drift. Simpler than Git packfiles; trades delta compression for clear per-blob presigned deduplication. |
| **Object Storage** | Provider interface (`azure` \| `s3` \| `r2` \| `minio`) | Blob bytes stream directly between client and object storage via time-limited SAS/presigned URLs (never through the API process). Azure Blob SAS cannot enforce exact Content-Length on PUT, so `push/finalize` verifies size and SHA-256 before committing metadata and rolls back quota on mismatch. |
| **Database** | MongoDB + Mongoose (`MONGO_AUTO_INDEX=false` + `npm run db:indexes`) | Flexible metadata schemas + atomic `findOneAndUpdate` Compare-and-Swap (`expectedOldHead`) on `Branch` without multi-row locks. Explicit index sync prevents surprise index builds during production cold starts. |
| **Auth & Tokens** | Short-lived in-memory JWT (`15m`) + rotating `HttpOnly` refresh families + `rsp_` PATs | Prevents XSS credential theft via Web Storage while preserving multi-tab silent refresh race tolerance (`REFRESH_RACE_WINDOW_MS`) and reuse-triggered family revocation. |
| **Scale & Jobs** | Optional Redis 7 (`ioredis`, `rate-limit-redis`, BullMQ worker) | Read-through Explore caching and distributed rate limits degrade cleanly to MongoDB/in-memory stores if Redis is unavailable; email dispatches inline when worker mode is off. |
| **Observability** | Pino JSON logs, `/healthz`, `/readyz`, Prometheus `/metrics`, optional Sentry | Zero-overhead Sentry exception hook with header scrubbing (`authorization`, `cookie`) and `requestId` correlation on every log and JSON error response. |

---

## Security Highlights

- **Zero Web-Storage Credentials:** Access tokens stay strictly in memory; refresh cookies are `HttpOnly; SameSite=Lax`, rotated on every refresh with atomic reuse detection; `rs_session` acts as a non-secret hint cookie with configurable `COOKIE_DOMAIN`.
- **404 Private Resource Isolation:** Unauthenticated or non-member requests for private repositories, branches, commits, trees, blobs, issues, or pull requests return `404 NOT_FOUND` instead of `403` to prevent repository enumeration.
- **No Trust in Client Hashes or Paths:** Server validates relative POSIX paths, rejects `\n`/`\r`/`\0`/`..`/`.reposphere`, recomputes tree and commit SHA-256 hashes, enforces per-repo & per-user quotas atomically, and checks email verification before public repo publishing.
- **CSP & Sanitization:** Helmet (`default-src 'none'` on API endpoints, scoped CSP on `/docs`), `express-mongo-sanitize`-style prototype/operator stripping, zod strict input validation, CORS allowlist, and Gitleaks history scanning in CI.

---

## Measured Performance & Test Coverage

- **Automated Test Suite (`npm run test:coverage`):** **41 test files / 131 tests passing**, covering unit vectors, auth reuse races, IDOR matrix, MinIO + Azurite presigned transfers, CLI E2E, social/PRs, Socket.IO, Redis fallback, and OpenAPI/Sentry:
  - **Statements:** `85.03%` | **Lines:** `86.26%` | **Functions:** `91.54%` | **Branches:** `69.12%`
- **Local Throughput Benchmark ([`docs/perf/REPORT.md`](./docs/perf/REPORT.md)):** Measured locally on Node v26.0.0 + MongoDB + Redis (20 concurrent workers, 200 requests/endpoint via `npx tsx docs/perf/run-benchmark.ts`):
  - `GET /healthz`: **3,563 RPS** (`p50: 2.49 ms`, `p95: 18.31 ms`)
  - `GET /api/v1/repos?limit=20` (MongoDB only): **1,767 RPS** (`p50: 10.23 ms`, `p95: 16.94 ms`)
  - `GET /api/v1/repos?limit=20` (Redis read-through): **5,801 RPS** (`p50: 3.23 ms`, `p95: 4.75 ms`)
  - `GET /api/v1/search?q=demo&type=all`: **1,931 RPS** (`p50: 9.86 ms`, `p95: 14.39 ms`)
  - MongoDB `.explain("executionStats")` confirmed `IXSCAN` (`visibility_1_createdAt_-1__id_-1` & `repo_1_number_1`) with `0 ms` execution time.

---

## Quickstart (< 5 Commands)

Requires **Docker**, **Node.js `26.x`** (`.nvmrc`), and npm workspaces.

```bash
git clone https://github.com/DISHA7-debug/VCS-Backend.git && cd VCS-Backend
cp .env.example .env   # fill JWT_ACCESS_SECRET and REFRESH_TOKEN_PEPPER (32+ chars)
docker compose up -d   # starts MongoDB, MinIO, Redis, Mailpit, and Azurite
npm install && npm run seed:demo -- --allow-demo
npm run dev            # API on http://localhost:3002 (docs at /docs)
```

> Or run infrastructure + API + BullMQ worker together with Docker Compose profiles: `docker compose --profile app up -d`.

---

## Project Structure

```text
├── cli/                  # RepoSphere CLI (@disha7-debug/reposphere)
├── packages/core/        # Shared SHA-256 hashing, path validation, canonical serialization
├── src/
│   ├── config/           # Zod env validation, limits, Pino logger
│   ├── db/               # Connection manager, 17 Mongoose schemas, explicit index sync
│   ├── jobs/             # Idempotent demo seed & storage orphan sweep
│   ├── middleware/       # Auth, policy authorize, rateLimit, sanitize, validate, errorHandler
│   ├── modules/          # Auth, Users, Repos, Issues, Pulls, VCS transfers/read, Search, Notifications
│   ├── observability/    # Optional Sentry initialization & scoped exception capture
│   ├── openapi/          # OpenAPI 3.0.3 specification for /docs
│   ├── queues/           # BullMQ email & maintenance queues with inline fallback
│   ├── realtime/         # Authenticated Socket.IO notification server
│   ├── services/         # Redis cache, Prometheus metrics, MailSender, Storage (S3/R2/MinIO/Azure)
│   ├── app.ts            # Express application composition
│   ├── server.ts         # HTTP + Socket.IO entrypoint with graceful shutdown
│   └── worker.ts         # BullMQ background job processor
├── test/                 # Integration, security, storage, CLI, and Phase 3–6 tests
└── docs/                 # Architecture specs, ADRs, deployment plans, perf benchmarks, interview notes
```

---

## Roadmap & Explicit Deferrals

- **Deferred from initial v1 release (`docs/08-definition-of-done.md`):**
  - `npm publish` for `@disha7-debug/reposphere` CLI package (built & tested in workspace; install-from-source docs active until public package release).
  - Issue assignees field and GitHub OAuth account linking (schema extension points reserved).
  - Custom apex domain DNS wiring (currently hosted cleanly via Vercel `.vercel.app` same-origin proxy to Azure Container Apps).
  - 2–3 minute recorded walkthrough video & live production Lighthouse re-check after deploying the Phase 3–6 container image revision.

---

## License

MIT — see [`LICENSE`](./LICENSE).
