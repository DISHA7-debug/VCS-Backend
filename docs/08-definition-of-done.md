# 08 - Definition of Done

Status audited after completing Phases 0–7 across `VCS-Backend` and `VCS-Frontend`. Items not ticked represent explicit cloud/manual release tasks deferred with notes in [`README.md`](./../README.md#roadmap--explicit-deferrals).

## 1. Functional completeness

- [x] A new user can register, verify email, log in, create a repo, and see it listed
- [x] From the CLI: `login`, `init`, `add`, `status`, `commit`, `log`, `branch`, `checkout`, `diff`, `push`, `pull`, `clone` all work
- [x] A scripted test proves: init, commit, push, clone into another directory, the two working trees are identical (byte for byte) (`cli/test/cli-e2e.test.ts` & CI `Playwright Full-Flow E2E`)
- [x] The web UI shows the same files, commits and diffs the CLI pushed
- [x] Branches can be created and switched in CLI and viewed in the UI
- [x] Issues: create, comment, label, close/reopen, per-repo numbering (`assignees` field explicitly deferred to post-v1 roadmap)
- [x] Stars and follows work and counters are correct
- [x] Contribution heatmap is computed from real commits (no random or hardcoded data)
- [x] Notifications arrive in real time for the documented events (`Socket.IO` + `/api/v1/notifications`)
- [x] Search returns repos and users (`/api/v1/search` + Command Palette)
- [x] No inert buttons, dead links or placeholder numbers remain in the UI

## 2. Authentication and authorization (doc 04)

- [x] Every non-public endpoint requires a valid token
- [x] Access token 15 min, in memory only; refresh in httpOnly Secure cookie with rotation
- [x] Refresh reuse detection revokes the family (tested in `test/phase1b-followups.test.ts` & `test/refresh-race.test.ts`)
- [x] Logout and logout-all work; password reset revokes all sessions
- [x] Email verification and password reset flows work
- [x] Personal access tokens with scopes; revocation works (`test/pats.test.ts`)
- [x] IDOR test matrix passes for every mutating endpoint (`test/policy-idor.test.ts`, `test/phase0-auth-idor.test.ts`)
- [x] Private repos return 404 to non-members (`test/phase0-hide-private-repos.test.ts`)
- [x] No `localStorage`/`sessionStorage` use for credentials

## 3. Security (doc 05)

- [x] No response contains `passwordHash`, token hashes, reset tokens, or other users' emails (`test/phase0-safe-populate.test.ts`)
- [x] helmet, strict CORS allowlist, HSTS in production, CSP on the SPA (`vercel.json` + API Helmet)
- [x] zod validation on every route; unknown keys rejected (`test/validate.test.ts`)
- [x] Rate limits on auth and write routes, backed by Redis when configured (`src/middleware/rateLimit.ts`)
- [x] Path traversal tests pass (server and CLI)
- [x] Repository content is never rendered as HTML; Markdown sanitized (`RepoAndIssues1bii.test.tsx`)
- [x] Object storage buckets/containers kept private with server-generated object keys; least-privilege IAM & Azure RBAC documented
- [x] Presigned/SAS URLs expire in 300s (<=10 min) and are issued only after authorization
- [x] Secrets only in environment; gitleaks clean on full history; `.env.example` present
- [x] `npm audit --omit=dev --audit-level=high` has zero unresolved findings in both repos
- [x] `SECURITY.md` present

## 4. Architecture and code quality (docs 02, 03)

- [x] Layered structure followed; controllers contain no business logic
- [x] TypeScript strict mode on backend, frontend and CLI
- [x] ESLint and Prettier clean; Husky pre-commit hooks configured
- [x] One API client on the frontend; API URL defined in one place (`src/lib/env.ts`)
- [x] No `console.log` in production code paths; Pino structured logging used
- [x] Consistent error envelope with request ids
- [x] ADRs written for the decisions listed in doc 02 (`docs/adr/`)
- [x] Legacy routes and wrong dependencies removed

## 5. Scalability and performance (doc 06)

- [x] All list endpoints use capped cursor pagination
- [x] Indexes created through explicit script (`npm run db:indexes`); `.explain("executionStats")` evidence saved in `docs/perf/REPORT.md`
- [x] No unbounded `count()` on hot request paths
- [x] Redis cache in place (`src/services/cache/redis.ts`) and tested with Redis stopped (`test/phase4-redis-readyz-metrics.test.ts`)
- [x] Worker process (`src/worker.ts`) with BullMQ handling email & maintenance with safe inline fallback
- [x] Blob bytes never pass through the API
- [x] `/healthz`, `/readyz`, `/metrics`, graceful shutdown tested
- [x] k6 smoke script (`docs/perf/k6-smoke.js`) and `docs/perf/REPORT.md` with before/after Redis numbers committed

## 6. Testing and CI

- [x] Backend coverage above 70% (`85.03%` statements, `86.26%` lines, `91.54%` functions across 41 files / 131 tests) enforced in CI
- [x] Frontend component tests (`16` files / `53` tests) and coverage run in CI
- [x] Playwright preview smoke + full-flow E2E (`register -> Mailpit -> login -> create repo -> CLI push -> view commit`) run in CI
- [x] GitHub Actions runs lint, typecheck, tests, build, audit and gitleaks secret scan on every PR
- [x] CI badge shown in README and `main` branch green

## 7. UI and UX

- [x] Landing page, login/register, dashboard, repo page (Code, Commits, Issues, PRs), profile, settings, 404
- [x] Skeleton loaders, empty states, toasts, form validation messages, ErrorBoundary
- [x] Light and dark theme (WCAG AA contrast verified)
- [x] Responsive from 375 px up; keyboard navigable; Playwright overflow checks in CI
- [x] Command palette (`Ctrl+K`) and working repo + user search
- [x] Idempotent demo seed (`npm run seed:demo -- --allow-demo`) populates public showcase repos
- [ ] Live production Lighthouse re-check after deploying the updated API container revision

## 7b. Operations

- [x] One-command local environment: `docker compose up -d` (and `docker compose --profile app up -d` for full stack)
- [x] Live deployment active on Vercel same-origin proxy (`https://vcs-frontend-five.vercel.app`) + Azure Container Apps + MongoDB Atlas + Azure Blob Storage
- [x] Optional Sentry hooks wired (`@sentry/node` + browser `src/lib/sentry.ts`) when DSN env vars are set
- [x] Deployment, backup, secret rotation, and Azure cost-guardrail plans documented (`docs/azure-deployment-plan.md`, `docs/deployment-plan.md`)

## 8. Documentation and recruiter readiness

- [x] README: pitch, live links, demo media slot, Mermaid architecture & ER diagrams, tech-choice table, security & performance sections, roadmap, local setup in under 5 commands
- [ ] 2-3 minute demo video recorded and linked in README (slot reserved)
- [x] Commit history follows Conventional Commits cleanly
- [x] `docs/interview-notes.md` covers object hashing, CAS branch updates, refresh rotation, PATs, presigned push, PR merges, Socket.IO, Redis, and scaling at 100k users
- [ ] User manual verification in GitHub repo settings (repo topics, pinned status, and Azure Container App rolling update to latest GHCR tag)
