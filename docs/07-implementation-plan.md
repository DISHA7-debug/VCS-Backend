# 07 - Implementation Plan

Work phase by phase. Each phase ends with a checkpoint: all tests green, docs updated, a short report written. Do not start the next phase until the checkpoint is accepted by the project owner.

Conventions for every task:
- Branch `feat/<phase>-<short-name>`; Conventional Commit messages; small commits; one pull request per task with a description of what changed and why.
- Add or update tests in the same PR. Update `.env.example` and docs when behaviour or config changes.
- Where a design decision is made, add a short ADR in `docs/adr/`.

## Phase -1: Bootstrap and local infrastructure (Day 1-2)

Goal: development must not depend on cloud accounts that are currently unavailable.

| ID | Task | Acceptance |
|----|------|------------|
| -1.1 | Create `docker-compose.yml` with MongoDB, MinIO, Redis, Mailpit | `docker compose up` starts everything; documented ports |
| -1.2 | Add `.env.example` and zod env validation | App refuses to start with missing/invalid env |
| -1.3 | Human task (owner): recreate MongoDB Atlas cluster and AWS S3 bucket + IAM user (see docs 02 and 05); store secrets only in the host's env settings | Checklist ticked by owner; no secrets in repo |
| -1.4 | Clean repo: remove `.apnaGit/`, `hello.txt`, `commit.json`; update `.gitignore`; remove `body-parse`, `http`, `mongodb`; plan `aws-sdk` v3 migration | Repo clean, app still boots |

## Phase 0: Hotfixes (same day as -1.4)

| ID | Task | Acceptance |
|----|------|------------|
| 0.1 | Set `select:false` on password; explicit populate fields everywhere | Test proves no hash or email in `/repo/*` responses |
| 0.2 | Filter private repos from public listings | Test: anonymous cannot see private repos |
| 0.3 | Add temporary auth guard on write routes (to be replaced in Phase 1) | Unauthenticated writes return 401 |

## Phase 1: Foundation, auth, security (Week 1)

| ID | Task | Acceptance |
|----|------|------------|
| 1.1 | Convert backend to TypeScript; layered structure per doc 02; `app.ts` / `server.ts` split | Build and lint pass |
| 1.2 | Move CLI to `cli/` package (still working as before for now) | API entry no longer imports yargs |
| 1.3 | Central error handler, error envelope, request id, pino logging | Consistent errors; request id in logs |
| 1.4 | zod validation middleware on all routes | Invalid input returns 400 with details |
| 1.5 | Security middleware: helmet, CORS allowlist, rate limiter tiers, mongo-sanitize, body limit | Tests for headers and limits |
| 1.6 | Auth per doc 04: register, login, refresh rotation with reuse detection, logout, logout-all | Auth test checklist passes |
| 1.7 | `authenticate` and `authorize` middleware; policy module `can()` | IDOR matrix tests pass |
| 1.8 | Rebuild user, repo, issue modules (new routes under `/api/v1`) with fixes from audit 3.2 | All previous bugs covered by regression tests |
| 1.9 | Email verification and password reset (Mailpit locally) | Flows tested end to end |
| 1.10 | Replace `aws-sdk` v2 with SDK v3 behind `StorageProvider` (MinIO locally) | Upload/download works on MinIO |
| 1.11 | GitHub Actions CI: lint, typecheck, test, build, audit, gitleaks | CI green on PR |

Checkpoint: API secure, documented via OpenAPI at `/docs`, tests green.

## Phase 2: Version-control engine (Week 2-3)

| ID | Task | Acceptance |
|----|------|------------|
| 2.1 | Hash and path utilities per doc 03 section 5, shared by CLI and server (shared package or copied with tests) | Test vectors pass on both sides |
| 2.2 | Commit and Branch models and services | Unit tests for tree validation and branch update |
| 2.3 | Push init/finalize endpoints with presigned URLs, verification, optimistic branch update | Concurrency test returns one 200 and one 409 |
| 2.4 | Pull plan and download URL endpoints | Clone reproduces the exact working tree |
| 2.5 | CLI rewrite: login (PAT), init, add, status, commit, log, branch, checkout, diff, push, pull, clone | Scripted E2E test: init, commit, push, clone elsewhere, identical trees |
| 2.6 | PAT endpoints and scopes | Scope enforcement tested |
| 2.7 | Read APIs: tree, blob, commits, commit detail, compare | Responses match pushed data |
| 2.8 | ActivityDaily updates and activity endpoint | Heatmap data matches commits |
| 2.9 | Orphan blob sweep job | Orphans removed after threshold in test |
| 2.10 | Publish CLI to npm (or document `npm link` if publishing is deferred) | `npx reposphere --help` works |

> **Phase 2C packaging note (`@reposphere/core` dependency):** Inside the workspace monorepo, `cli/` imports `@reposphere/core` via npm workspaces. When publishing `reposphere` to npm (`2.10`), either (a) publish `@reposphere/core` publicly first and depend on an exact pinned semver version, or (b) bundle `@reposphere/core` directly into `cli/dist` during build (`tsup`/`esbuild`) so `npm install -g reposphere` / `npx reposphere` installs cleanly without requiring a scoped companion package. Bundling (with `@reposphere/core` kept as a `devDependency`/bundled workspace package) is simpler for standalone CLI distribution, whereas publishing `@reposphere/core` keeps it importable cleanly by external tools.

Checkpoint: record a terminal demo (push from CLI, see it in API responses).

## Phase 3: Product features (Week 3-4)

| ID | Task | Acceptance |
|----|------|------------|
| 3.1 | Issues: numbers, author, assignees, labels, state, comments | Tests incl. per-repo numbering under concurrency |
| 3.2 | Stars and follows with counters | Idempotent toggle tests |
| 3.3 | Public profile and repo list endpoints | Privacy rules verified |
| 3.4 | Search (text index) for repos and users | Pagination and ranking sane |
| 3.5 | Notifications via queue + authenticated Socket.IO | Event received in integration test |
| 3.6 | Collaborators and roles | Permission matrix tests |
| 3.7 | Pull requests with fast-forward merge (P1) | Merge updates branch atomically |

## Phase 4: Scalability and efficiency (Week 4)

| ID | Task | Acceptance |
|----|------|------------|
| 4.1 | Cursor pagination helper applied to all lists | No `skip` in list queries |
| 4.2 | Explicit indexes and migration script; `autoIndex` off in production | `explain()` evidence recorded in docs/perf |
| 4.3 | Redis cache layer and Redis-backed rate limits | Works with Redis stopped |
| 4.4 | Worker process and BullMQ queues per doc 06 | Jobs retry and survive restarts |
| 4.5 | Metrics endpoint, health/readiness, graceful shutdown | Verified in a test |
| 4.6 | k6 scripts, baseline and after-optimization runs | `docs/perf/REPORT.md` committed |

## Phase 5: Frontend and UI overhaul (parallel from Week 2)

| ID | Task | Acceptance |
|----|------|------------|
| 5.1 | Convert to TypeScript; single API client with refresh interceptor; AuthProvider with in-memory token | No `localStorage` for tokens |
| 5.2 | TanStack Query for all server state; remove duplicated fetch code and hardcoded URLs | One place defines the API URL |
| 5.3 | Design tokens, light/dark theme, toast system, skeletons, empty states, error boundary, 404 | No `alert()` anywhere |
| 5.4 | Landing page with hero, features, CLI demo GIF, "Try demo account" | Loads under 2 s on a throttled profile |
| 5.5 | Auth pages with validation, verify-email and reset flows, sessions and tokens settings | Flows work against the API |
| 5.6 | Repo page: Code (tree and viewer), Commits, Commit detail with diff, Branches, Issues, PRs | Shows exactly what the CLI pushed |
| 5.7 | Profile with real heatmap, repos, stars, follow button | No fake data remains |
| 5.8 | Command palette (Ctrl+K) and working search | Keyboard accessible |
| 5.9 | Accessibility and responsive pass (375 px to desktop); Lighthouse 90+ | Scores recorded in README |
| 5.10 | Frontend tests (Vitest + Testing Library) and a Playwright E2E for register, create repo, view pushed commit | CI runs them |

## Phase 6: Quality and DevOps (Week 3-4, parallel)

| ID | Task | Acceptance |
|----|------|------------|
| 6.1 | Test coverage targets: backend services around 70 percent or better; critical auth paths fully covered | Coverage report in CI |
| 6.2 | Dockerfiles (non-root), compose for full stack, production build | One command runs everything |
| 6.3 | OpenAPI/Swagger docs generated from zod schemas or maintained alongside | `/docs` live |
| 6.4 | Sentry (API and web), structured logs | Test error appears |
| 6.5 | Husky pre-commit (lint, format, gitleaks), Prettier, ESLint | Hooks run |
| 6.6 | Deployment pipeline per chosen option (doc 02 section 5), custom domain with same-site setup | Live URL works with cookies |
| 6.7 | Seed script producing a realistic demo account | `npm run seed` gives a populated demo |

## Phase 7: Packaging for recruiters (final 2-3 days)

| ID | Task | Acceptance |
|----|------|------------|
| 7.1 | README: pitch, live link, GIF, architecture and ER diagrams, tech-choice table, security and performance sections, roadmap | Reviewed top to bottom |
| 7.2 | 2-3 minute demo video and screenshots | Linked from README |
| 7.3 | `SECURITY.md`, `CONTRIBUTING.md`, license, issue templates | Present |
| 7.4 | ADRs complete; interview Q&A notes in `docs/interview-notes.md` | Present |
| 7.5 | Final pass against `docs/08-definition-of-done.md` | Every box ticked or explicitly deferred with reason |

## Two-week fallback scope

If time is short, deliver exactly: Phase -1, 0, Phase 1 (1.1 to 1.8, 1.11), Phase 2 (2.1 to 2.5 and 2.7), 2.8, Phase 5 (5.1 to 5.4, 5.6, 5.7), a handful of tests with CI (6.1 partial), and Phase 7.1 to 7.2.

## Dependencies between phases

```mermaid
flowchart LR
  P_1[Phase -1 Bootstrap] --> P0[Phase 0 Hotfix] --> P1[Phase 1 Auth/Security]
  P1 --> P2[Phase 2 VCS engine]
  P1 --> P5[Phase 5 Frontend]
  P2 --> P3[Phase 3 Features]
  P2 --> P5
  P3 --> P4[Phase 4 Scale]
  P1 --> P6[Phase 6 DevOps]
  P4 --> P7[Phase 7 Packaging]
  P5 --> P7
  P6 --> P7
```
