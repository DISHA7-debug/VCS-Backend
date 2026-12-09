# 02 - Architecture

## 1. System context

```mermaid
flowchart LR
  Dev[Developer] -->|CLI: push/pull| API
  User[Browser user] -->|HTTPS| SPA[React SPA]
  SPA -->|REST + cookie refresh| API[Express API]
  Dev -->|presigned PUT/GET| S3[(AWS S3)]
  API --> DB[(MongoDB Atlas)]
  API --> Redis[(Redis)]
  API -->|presign| S3
  API -->|enqueue| Q[BullMQ queue]
  Q --> Worker[Worker]
  Worker --> DB
  Worker --> SES[AWS SES]
  API <-->|Socket.IO| SPA
```

## 2. Components

| Component | Responsibility | Notes |
|-----------|----------------|-------|
| React SPA | UI, state caching, token in memory | Talks only to the API (and S3 via API-issued URLs if needed) |
| Express API | Auth, authorization, validation, business logic, presigning | Stateless; horizontally scalable |
| CLI (`reposphere`) | Local repo operations, hashing, push/pull | Separate package, published to npm, uses personal access token |
| MongoDB | Users, repos, commits, branches, issues, tokens, activity | Atlas free tier initially |
| S3 | Immutable file blobs keyed by hash | Never public; access via presigned URLs |
| Redis | Cache, rate-limit counters, BullMQ, Socket.IO adapter | Optional locally; required from Phase 4 |
| Worker | Emails, notification fan-out, post-push jobs | Same codebase, different entry point |

## 3. Backend layering

```
apps/api (or repo root)
  src/
    server.ts              # bootstrap, graceful shutdown
    app.ts                 # express app wiring (testable without listening)
    config/                # env.ts (zod-validated), logger.ts, constants.ts
    modules/
      auth/      auth.routes.ts auth.controller.ts auth.service.ts auth.schemas.ts
      users/     ...
      repos/     ...
      vcs/       push.service.ts pull.service.ts hash.ts diff.ts merge.ts
      issues/    ...
      notifications/ ...
    middleware/  authenticate.ts authorize.ts validate.ts rateLimit.ts errorHandler.ts requestId.ts
    storage/     StorageProvider.ts S3Storage.ts (MinIO via same S3 client)
    jobs/        queues.ts workers/*.ts
    db/          connection.ts models/*.ts
    realtime/    socket.ts
    utils/       pagination.ts apiError.ts asyncHandler.ts
  test/          unit/ integration/ fixtures/
```

Rules:

- Controllers only parse/validate input and shape responses. Business logic lives in services. Services never touch `req` or `res`.
- Models are the only place that knows Mongoose.
- Every route declares: auth requirement, zod schema, rate-limit tier.
- `app.ts` exports the app; `server.ts` listens. Tests import `app`.

## 4. Frontend structure

```
src/
  main.tsx  App.tsx  routes.tsx
  api/        client.ts (axios + refresh interceptor)  endpoints/*.ts  types.ts
  auth/       AuthProvider.tsx useAuth.ts ProtectedRoute.tsx
  components/ ui/ (Button, Toast, Skeleton, Modal...)  layout/ (Navbar, Shell)
  features/   repos/ commits/ files/ issues/ profile/ notifications/ search/
  hooks/      useDebounce.ts useHotkeys.ts
  styles/     tokens.css theme.css
  pages/      Landing, Login, Register, Dashboard, RepoPage, ProfilePage, NotFound
```

Rules: server state via TanStack Query only; no `localStorage` for tokens; one API client; no `alert()`.

## 5. CLI package

```
cli/
  package.json   # bin: { "reposphere": "dist/index.js" }
  src/index.ts   commands/{login,init,add,status,diff,commit,log,branch,checkout,push,pull,clone}.ts
  src/core/      hash.ts ignore.ts workingTree.ts objectStore.ts apiClient.ts
```

Local metadata directory: `.reposphere/` (`HEAD`, `config.json`, `index.json`, `objects/`, `refs/heads/`). Credentials stored in the user's home config file with permission 0600, never in the repo directory.

## 6. Environments

| Environment | Database | Object store | Other | Purpose |
|-------------|----------|--------------|-------|---------|
| local | MongoDB container | MinIO container | Redis, Mailpit containers | Day-to-day dev; works with no cloud accounts |
| test (CI) | mongodb-memory-server or service container | MinIO service or mocked | - | Automated tests |
| production | MongoDB Atlas | AWS S3 | Redis (managed or small instance), SES | Live demo |

`docker-compose.yml` must start the full local stack with one command.

### Environment variables (validated at boot with zod)

| Variable | Example | Notes |
|----------|---------|-------|
| NODE_ENV | development | |
| PORT | 3002 | |
| MONGODB_URI | mongodb://localhost:27017/reposphere | Atlas URI in production, never committed |
| JWT_ACCESS_SECRET | (random, 32+ bytes) | |
| REFRESH_TOKEN_PEPPER | (random, 32+ bytes) | Used when hashing refresh tokens |
| ACCESS_TOKEN_TTL | 15m | |
| REFRESH_TOKEN_TTL_DAYS | 30 | |
| CORS_ORIGINS | https://app.example.com | Comma-separated allowlist |
| COOKIE_DOMAIN | .example.com | Optional |
| S3_BUCKET, S3_REGION | | |
| S3_ENDPOINT | http://localhost:9000 | Only for MinIO |
| AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY | | Prefer an IAM role in production if hosted on AWS |
| REDIS_URL | redis://localhost:6379 | |
| SES_FROM, SMTP_URL | | SES in production, Mailpit locally |
| GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET | | OAuth |
| APP_URL, API_URL | | For links in emails and OAuth redirects |

Commit an `.env.example` with every key and no secrets.

## 5. Deployment options

| Option | Layout | Trade-off |
|--------|--------|-----------|
| A (default, lowest cost) | Frontend on Vercel or Amplify; API on Render (or similar); Atlas M0; S3 | Free-tier friendly; free hosts may sleep when idle |
| B (AWS-heavy for resume) | Frontend on S3 + CloudFront; API on App Runner or ECS/Fargate or EC2; Atlas; S3; SES; CloudWatch | More cloud skill on show; more setup and cost |

Pick one and document it in the README. Whichever is chosen, put frontend and API under the **same site** (for example `app.example.com` and `api.example.com`) so refresh cookies can use `SameSite=Lax` or `Strict` (see 04-auth.md).

## 6. Cross-cutting conventions

- **API versioning:** all routes under `/api/v1`.
- **Error envelope:** `{ "error": { "code": "REPO_NOT_FOUND", "message": "...", "details": [...], "requestId": "..." } }`.
- **Success lists:** `{ "items": [...], "nextCursor": "..." | null }`.
- **Request ID:** generated per request, returned in `X-Request-Id`, included in every log line.
- **Logging:** pino JSON; never log passwords, tokens, cookies or full request bodies.
- **Time:** store UTC; ISO-8601 in API.
- **IDs in URLs:** public resources addressed by `owner/name` and issue `number`, not raw ObjectIds, where practical.
- **Commits:** Conventional Commits; feature branches; PR per task; squash or rebase merge.

## 7. Key decisions (ADR index; write each as `docs/adr/NNN-title.md`)

| ADR | Decision | Main trade-off to explain |
|-----|----------|---------------------------|
| 001 | MongoDB for metadata | Flexible documents vs relational joins for PRs/permissions |
| 002 | Content-addressed S3 blobs per repo | Dedupe and integrity vs extra hashing work and orphan cleanup |
| 003 | Presigned URLs for blob transfer | API stays light and credential-free CLI vs extra round trips |
| 004 | Short access token plus rotating refresh cookie | Security vs complexity of refresh handling |
| 005 | Same-site deployment for cookies | Simpler CSRF story vs needing a custom domain |
| 006 | Embedded tree in Commit with size cap | Fast reads vs 16 MB document limit |
| 007 | BullMQ for background work | Responsiveness vs operating Redis |
| 008 | TypeScript end to end | Safety vs ramp-up time |
