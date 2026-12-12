# Pre-Deployment Release Gates (`RepoSphere`)

Every item below is a **hard release gate** before exposing the backend publicly on AWS / MongoDB Atlas / Redis. Local Docker development intentionally allows lighter substitutes (Mailpit, MinIO, in-memory rate-limit store, temporary legacy route wrappers) that must **never** be shipped to public production traffic.

---

## 1. Legacy Compatibility Removal (Blocking)
- [x] **Remove all legacy pre-v1 routes** listed in [`docs/legacy-routes.md`](./legacy-routes.md) once Phase 5 frontend migration (`/api/v1` + cookie auth + in-memory access token) is merged.
- [ ] **Socket.IO hardening / cutover:** Ensure Socket.IO remains disabled or upgraded with JWT handshake authentication + server-derived `user:<id>` rooms + strict CORS allowlist (Phase 3.5).

## 2. Background Workers & Storage Hygiene (Blocking)
- [ ] **Orphan blob & expired push session sweep active:** Run the Phase 2D/4 worker process executing `sweepExpiredPushSessions` and `purgeOrphanRepositoryObjects` on a recurring schedule (`maintenance` queue) so blobs orphaned by client crashes, network drops, or `409 NON_FAST_FORWARD` races cannot accumulate indefinitely.
- [ ] **Repository deletion S3 cleanup:** Batched prefix deletion (`repos/<repoId>/objects/` via `deletePrefix`) runs on `deleteRepositoryByDoc`; verify Phase 4 `maintenance` queue fallback is enabled so transient S3 failures during deletion are retried safely.
- [ ] **S3 bucket lifecycle rule:** Configure an S3 lifecycle rule to abort incomplete multipart uploads after 24 hours, enable default encryption (SSE-S3 or KMS), and keep **Block All Public Access** turned on (all object reads go exclusively through authorized short-lived `<= 600s` presigned URLs).

## 3. Multi-Instance Rate Limiting, Cache & Session Store (Blocking)
- [ ] **Redis-backed rate limiting:** Replace the default `express-rate-limit` in-memory store with a shared Redis store across all API replicas so `auth` strict limits and `push/init` limits cannot be bypassed via round-robin load balancing.
- [ ] **Redis cache resilience verified:** Confirm fallback behavior with Redis degraded (`GET` / rate-limit fallback logs warning cleanly without crashing API requests).
- [ ] **Short-TTL `tokenVersion` cache invalidation:** Enable and verify invalidation on password change, password reset, and `logout-all` (`docs/06-backend-scaling.md`).

## 4. Database, Indexes & Migrations (Blocking)
- [ ] **`autoIndex: false` in production:** Disable runtime Mongoose `autoIndex` in production and run explicit index creation during deploy before routing traffic.
- [ ] **Query plans verified (`explain()`):** Confirm hot paths (branch lookup, commit listing, repo/user pagination, pending session counts, orphan lookups) use indexes (`IXSCAN`, zero collection scans) and respect `LIMITS.QUERY_MAX_TIME_MS`.
- [ ] **Atlas TLS & least-privilege DB user:** Connect with SRV TLS and a dedicated application database role (no Atlas admin credentials in runtime env).

## 5. Authentication, Email & Secrets (Blocking)
- [ ] **Environment & secrets hygiene:** Strong random `JWT_ACCESS_SECRET` and `REFRESH_TOKEN_PEPPER` (`openssl rand -hex 32`), `NODE_ENV=production` (enforcing `Secure` cookies and HSTS), and strict `CORS_ORIGINS` (zero `*` or localhost origins).
- [ ] **Same-site custom domain & cookie scoping:** Host frontend and API under the same registrable site (e.g., `app.<domain>` and `api.<domain>`) with `SameSite=Lax`. Set `COOKIE_DOMAIN=.<domain>` so the non-secret `rs_session` hint cookie is scoped to `.<domain>` and readable by the frontend before startup refresh, while keeping the `HttpOnly` `rsp_refresh` cookie host-only to `api.<domain>`. On `localhost` development, leave `COOKIE_DOMAIN` unset so neither cookie sets `Domain`.
- [ ] **`TRUST_PROXY` configured for your edge topology:** Keep `TRUST_PROXY=false` in local development; set `TRUST_PROXY=1` on Render or behind a single AWS ALB (`2` behind CloudFront + ALB) so rate limiters read the real client IP from `X-Forwarded-For`. **Warning:** without `TRUST_PROXY` configured behind a reverse proxy or load balancer, Express sees every visitor as the proxy's IP — all users share a single rate-limit bucket and one user can trigger 429 lockouts for everyone.
- [ ] **Transactional email via AWS SES:** Swap local SMTP/Mailpit for production SES sender with SPF/DKIM/DMARC verified; keep `REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS=true`.
- [ ] **IAM & least privilege:** Production API runs under an IAM role scoped solely to `s3:PutObject`, `s3:GetObject`, `s3:HeadObject`, `s3:DeleteObject`, and `s3:ListBucket` on the dedicated RepoSphere bucket + `ses:SendEmail`.
- [ ] **HTTPS enforcement:** TLS termination active on API and frontend; CLI rejects non-HTTPS remotes outside localhost.
- [ ] **Frontend Content-Security-Policy (CSP):** Deliver strict CSP response headers on the SPA (`vercel.json` / CDN edge):
  - `default-src 'self'`
  - `script-src 'self'` (no `'unsafe-inline'` or `'unsafe-eval'`)
  - `style-src 'self' 'unsafe-inline'` (required for `@primer/react` and inline React style attributes while scripts remain strictly `'self'`)
  - `font-src 'self'` (self-hosted `@fontsource` Inter & JetBrains Mono only; zero third-party font CDNs)
  - `img-src 'self' data: https:` (same-origin assets/SVG data URIs plus validated `https://` user avatars; rendered READMEs strip/block external `<img>` tags)
  - `connect-src 'self' https://api.<domain>` (exact API origin replacing wildcard `https:` for production builds)
  - `frame-ancestors 'none'` (clickjacking protection)
  - `object-src 'none'` (block plugins/Flash/PDF embeds)
  - `base-uri 'self'` and `form-action 'self'` (prevent base tag hijacking and cross-origin form submission)

## 6. Observability, Readiness & Load Verification (Blocking)
- [ ] **Health vs readiness probes:** `/healthz` and `/readyz` (checking MongoDB + S3 + Redis connectivity) wired into orchestrator health checks and graceful `SIGTERM` shutdown (`server.close()` draining in-flight requests cleanly).
- [ ] **Structured logs & error tracking:** `pino` redaction confirmed (`authorization`, `cookie`, tokens, passwords stripped) and alerts configured for `5xx` spikes, p95 latency regression, and BullMQ dead-letter growth.
- [ ] **k6 & security checks green:** `gitleaks`, `npm audit --omit=dev --audit-level=high`, full CI test suite (unit + integration + Playwright E2E), and k6 baseline/optimized report (`docs/perf/REPORT.md`) signed off.
