# RepoSphere Production Deployment Plan

> **Status:** Planning document only — **do not execute** until all prerequisites below are provisioned in their respective host dashboards and every applicable gate in [`docs/deploy-gates.md`](./deploy-gates.md) is satisfied.  
> **Security Rule:** Never commit secrets, database passwords, SMTP credentials, tokens, or AWS access keys to git or paste them into chat logs. Enter secrets solely in your hosting provider's encrypted Environment Variables UI.

---

## 1. Accounts I Must Create (In Order) & Exact Dashboard Settings

Complete these accounts in sequence because each provides outputs required by the next:

1. **Domain Registrar / DNS (e.g., Cloudflare, Route 53, Namecheap)**
   - Register domain (example: `reposphere.dev`). Keep DNS management active; disable orange-cloud HTTP proxying on CNAMEs until TLS certificates issue cleanly.
   - Reserve subdomains: `app.reposphere.dev` (SPA) and `api.reposphere.dev` (API).
2. **MongoDB Atlas**
   - Create Project `reposphere` -> Deploy Cluster **`M0` Sandbox** (AWS, choose same region as API & S3, e.g., `us-east-1` or `ap-south-1`).
   - **Database Access:** Create **two separate users**, each scoped solely to **Built-in Role -> `readWrite` on database `reposphere`** (never `atlasAdmin`):
     - `reposphere-api` (API service)
     - `reposphere-sweeper` (scheduled orphan-sweep job)
   - **Network Access:** Add API host's static outbound IPs if available; otherwise start with `0.0.0.0/0` **only** with the mandatory mitigations in §3.2.
3. **AWS Account (`S3` + `IAM` + `SES`)**
   - Enable **MFA** on root user immediately, confirm **zero root access keys** exist, and create a **`$10 USD` AWS Budgets** billing alert.
   - **S3 Bucket (`reposphere-blobs-prod`, `us-east-1`):**
     - **Block Public Access:** **ON** (all 4 checkboxes).
     - **Bucket Versioning:** **Enabled**.
     - **Default Encryption:** **SSE-S3 (`AES256`)**.
     - **Lifecycle Rules:** (a) Abort incomplete multipart uploads after **1 day**; (b) Permanently delete noncurrent versions after **30 days**.
   - **IAM:** Create **two separate least-privilege IAM users** (or an **ECS Task Role** if hosting on AWS) — policies in §3.3. Never create/use root keys.
   - **SES:** Create Verified **Domain Identity** (`reposphere.dev`), publish generated `DKIM` (`CNAME`), `SPF` (`TXT`), and `DMARC` (`TXT`) records, request **Production Access** (exit sandbox), and generate **SMTP Credentials**.
4. **Backend API & Cron Host (Render — Recommended MVP, or AWS ECS Fargate)**
   - Connect `DISHA7-debug/VCS-Backend` (`main`).
   - **Web Service (`reposphere-api`):** Tier **`Starter` (`$7/mo`, non-sleeping)**, Build: `npm ci && npm run build`, Start: `npm start`, Health Check Path: `/healthz`.
   - **Cron Job (`reposphere-orphan-sweep`):** Schedule `0 * * * *` (hourly), Command: `npm run sweep:orphans`.
5. **Frontend Host (Vercel)**
   - Import `DISHA7-debug/VCS-Frontend` (`main`), Framework Preset **`Vite`**, Build: `npm run build`, Output Dir: `dist`.
   - Environment Variable: `VITE_API_URL=https://api.<domain>`.
   - Domains: attach `app.<domain>` (`CNAME` -> `cname.vercel-dns.com`) and redirect apex `@` (`<domain>`) -> `https://app.<domain>`.
6. **Managed Redis — Upstash or Render Key Value *(Deferred until Phase 4 / >1 API instance)***
   - Region matching API, TLS (`rediss://`) enabled, Eviction Policy **`noeviction`** (once BullMQ queues run).

---

## 2. First-Deploy Topology vs. Phase 4 Scaling Transition

### 2.1 Explicit First-Deploy Topology (Single-Instance Launch)
- **Web SPA (`VCS-Frontend`):** Static Vite bundle on Vercel CDN (`https://app.<domain>`).
- **API (`VCS-Backend`):** **One** stateless Node.js API service (`https://api.<domain>`, running `npm start`), configured with **in-memory rate limiting** (valid because only `1` API replica exists) and `TRUST_PROXY` matching your edge hop count (`1` on Render or single AWS ALB).
- **Maintenance Worker:** Scheduled cron job executing `npm run sweep:orphans` hourly to clean abandoned push-session blobs after their 24h grace window.
- **Redis:** **Optional until Phase 4**; omitted from the initial single-instance launch to keep cost minimal (`~$8–$10/mo`). *(Note: `express-rate-limit` uses in-memory storage per process while single-instance.)*

### 2.2 What Changes When Redis and Workers Arrive (Phase 4)
1. **Shared Rate-Limit & Cache Store:** Wire `REDIS_URL` (`rediss://`) into `express-rate-limit` and short-TTL `tokenVersion` invalidation cache (`docs/deploy-gates.md` §3). API instances can then scale horizontally (`2+` replicas) without clients bypassing strict rate limits across replicas.
2. **BullMQ Background Queues & Dedicated Worker Process:** Add a continuously running worker process (`email`, `notifications`, `maintenance` queues) using the same codebase, migrating `runOrphanBlobSweep` from cron into a BullMQ repeatable job (`orphan-blob-sweep`). Set Redis eviction policy to `noeviction`.
3. **Readiness Probe Expansion:** Add `/readyz` verifying live connectivity to **MongoDB + S3 + Redis** alongside `/healthz`.
4. **Socket.IO Real-Time (Phase 3.5+):** Keep disabled until JWT handshake auth + Redis adapter + sticky sessions are enabled.

---

## 3. Infrastructure Security, Cost Ladder & Mitigations

### 3.1 Domain & Same-Site Cookie Scoping
- Host SPA on `app.<domain>` and API on `api.<domain>` (same registrable parent `<domain>`).
- Set **`COOKIE_DOMAIN=.<domain>`** so the non-secret `rs_session=1` hint cookie (`SameSite=Lax; Secure`) is readable by frontend startup logic, while the `HttpOnly` `rsp_refresh` cookie stays host-only to `api.<domain>`.

### 3.2 MongoDB Atlas Network Access Trade-off (`0.0.0.0/0` vs. IP Allowlist)
- **Trade-off:** Low-cost/free PaaS hosts (including Render Starter without static egress add-ons) rotate dynamic outbound IPs, often requiring `0.0.0.0/0` in Atlas Network Access initially.
- **Mandatory Mitigations when `0.0.0.0/0` is active:**
  1. High-entropy generated DB passwords (`>= 24` random characters, never reused).
  2. Strict TLS (`mongodb+srv://...`, TLS 1.2+ verified).
  3. Least-privilege role (`readWrite` on database `reposphere` only — never Atlas admin).
  4. **Separate DB users per service** (`reposphere-api` for the API and `reposphere-sweeper` for the orphan-sweep cron) so one compromised runtime credential can be rotated independently.
  5. **Production `autoIndex: false`:** Disable Mongoose runtime `autoIndex` in production and run explicit index creation during deploy before routing traffic.
- **Path to IP Restriction:** Upgrade to fixed outbound egress IPs (Render Standard/Pro static outbound IPs or AWS NAT Gateway) and replace `0.0.0.0/0` with exact `/32` CIDRs — or move to Atlas `M10+` with AWS VPC Peering / PrivateLink.

### 3.3 AWS Credentials: Separate Least-Privilege IAM Identities & 90-Day Rotation
- **If hosting on AWS (ECS Fargate / App Runner):** **Use an IAM Task Role** instead of static IAM user access keys (zero long-lived secrets in env vars).
- **If hosting outside AWS (Render):** Create **two separate IAM users** — **never root**, rotate keys **every 90 days** (`USER ACTION REQUIRED`):
  - **IAM User 1 — `reposphere-api-prod`** (full repo object operations + SES mail):
    ```json
    {
      "Version": "2012-10-17",
      "Statement": [
        {
          "Sid": "ApiRepoObjects",
          "Effect": "Allow",
          "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
          "Resource": "arn:aws:s3:::YOUR_BUCKET_NAME/repos/*"
        },
        {
          "Sid": "ApiBucketList",
          "Effect": "Allow",
          "Action": ["s3:ListBucket"],
          "Resource": "arn:aws:s3:::YOUR_BUCKET_NAME",
          "Condition": { "StringLike": { "s3:prefix": ["repos/*"] } }
        },
        {
          "Sid": "ApiSesSend",
          "Effect": "Allow",
          "Action": ["ses:SendEmail"],
          "Resource": "*"
        }
      ]
    }
    ```
  - **IAM User 2 — `reposphere-sweeper-prod`** (`runOrphanSweep.ts` only — **no `PutObject`, no `ses:SendEmail`**):
    ```json
    {
      "Version": "2012-10-17",
      "Statement": [
        {
          "Sid": "SweeperReadAndDeleteOrphans",
          "Effect": "Allow",
          "Action": ["s3:GetObject", "s3:DeleteObject"],
          "Resource": "arn:aws:s3:::YOUR_BUCKET_NAME/repos/*"
        },
        {
          "Sid": "SweeperListObjects",
          "Effect": "Allow",
          "Action": ["s3:ListBucket"],
          "Resource": "arn:aws:s3:::YOUR_BUCKET_NAME",
          "Condition": { "StringLike": { "s3:prefix": ["repos/*"] } }
        }
      ]
    }
    ```
    *(Note: `s3:HeadObject` is authorized by `s3:GetObject` in AWS IAM.)*

### 3.4 Recommended Demo Setup, Monthly Costs & Upgrade Value Ladder

> **Recommendation:** Do **not** deploy the demo API on a free sleeping tier (`$0/mo` instances spin down after 15 minutes of inactivity and fail cold browser page loads / CLI push handshakes with `30–60s` stalls or timeouts). Use **`Render Starter ($7/mo)`** as the minimum non-sleeping API tier.

**Cheapest Realistic Non-Sleeping First-Deploy Setup (`~$8–$10/mo`):**
- **Frontend:** Vercel Hobby (`$0/mo`, non-commercial/demo)
- **API:** Render Web Service **`Starter`** (`$7/mo`, always-on 512 MB RAM / `0.5` CPU)
- **Orphan Sweep:** Render Cron Job (`$1/mo` minimum prorated hourly run)
- **Database:** MongoDB Atlas **`M0` Sandbox** (`$0/mo`, 512 MB)
- **Object Storage + Email:** AWS S3 + SES (`~$0–$2/mo` pay-as-you-go for demo volume)
- **Redis:** Deferred (`$0/mo` until Phase 4)

| Upgrade Step | Extra Cost / Mo | What the Upgrade Buys |
|---|---|---|
| Render Free (`$0`) -> **Render Starter (`$7`)** | `+$7` | **Eliminates 15-min idle sleep & 50s cold starts**; keeps auth refresh and CLI pushes responsive |
| Render Starter (`$7`) -> **Render Standard (`$25`)** | `+$18` | `2 GB RAM` + higher CPU; enables **static outbound IPs** so Atlas `0.0.0.0/0` can be locked down; supports multi-replica scaling |
| Atlas `M0` (`$0`) -> **Atlas `M10` (`~$57`)** | `+$57` | Dedicated cluster, removes `512 MB` storage cap, unlocks **automated daily backups + PITR** and **AWS VPC Peering / PrivateLink** |
| **Add Upstash / Render Key Value Redis** | `+$0–$15` | Required for **multi-replica API rate limiting**, `tokenVersion` cache invalidation, and **Phase 4 BullMQ worker queues** (`noeviction`) |
| Render PaaS -> **AWS ECS Fargate + ALB (`~$35–$55`)** | `+$10–$30` | Full AWS VPC isolation, **IAM Task Roles (zero static AWS keys)**, CloudFront + WAF support |
| Vercel Hobby (`$0`) -> **Vercel Pro (`$20/seat`)** | `+$20` | Required for commercial production apps, higher edge bandwidth, team protections |

---

## 4. Exact Production `connect-src` CSP & Environment Variables

### 4.1 Frontend (`VCS-Frontend`) & Exact `vercel.json` `connect-src`
1. Set `VITE_API_URL=https://api.<domain>` (e.g., `https://api.reposphere.dev`) in **Vercel -> Project Settings -> Environment Variables**.
2. Lock down [`VCS-Frontend/vercel.json`](../../VCS-Frontend/vercel.json) `Content-Security-Policy` `connect-src` from the preview placeholder (`connect-src 'self' https:`) to your exact public API origin:
   ```text
   default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: https:; connect-src 'self' https://api.reposphere.dev; frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'
   ```
3. **Setting `connect-src` without committing secrets:**
   - The public API hostname (`https://api.<domain>`) is **not a secret** — unlike API keys or DB URIs, it is shipped publicly in the client JS bundle (`VITE_API_URL`) and visible in browser network DevTools.
   - To avoid hardcoding environment-specific domains in shared PRs across preview/staging/prod, keep `https:` only for ephemeral previews or run a small Vite/Node build step (`build` script) that injects `new URL(process.env.VITE_API_URL).origin` into `dist/vercel.json` or Vercel Edge middleware — **never commit any `.env`, tokens, or backend secrets into git**.

### 4.2 Backend API Env (`src/config/env.ts`)
Set all values in **Render / ECS Service Environment Variables**:

| Variable | Value (First Deploy) | Secret? |
|---|---|---|
| `NODE_ENV` | `production` | No |
| `PORT` | `3002` (or host `$PORT`) | No |
| `APP_URL` | `https://app.<domain>` | No |
| `API_URL` | `https://api.<domain>` | No |
| `CORS_ORIGINS` | `https://app.<domain>` | No |
| `COOKIE_DOMAIN` | `.<domain>` (required for readable `rs_session`) | No |
| `TRUST_PROXY` | `1` (Render / single AWS ALB; `2` for CloudFront + ALB) | No |
| `MONGODB_URI` | `mongodb+srv://reposphere-api:<pass>@<cluster>.mongodb.net/reposphere?retryWrites=true&w=majority` | **Yes** |
| `JWT_ACCESS_SECRET` | Random 64-char hex (`openssl rand -hex 32`) | **Yes** |
| `REFRESH_TOKEN_PEPPER` | Distinct random 64-char hex (`openssl rand -hex 32`) | **Yes** |
| `ACCESS_TOKEN_TTL` | `15m` | No |
| `REFRESH_TOKEN_TTL_DAYS` | `30` | No |
| `REFRESH_RACE_WINDOW_MS` | `10000` | No |
| `REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS` | `true` | No |
| `S3_BUCKET` | `reposphere-blobs-prod` | No |
| `S3_REGION` | `us-east-1` (match Atlas & API region) | No |
| `S3_ENDPOINT` | **Leave unset** | No |
| `AWS_ACCESS_KEY_ID` | Key for `reposphere-api-prod` (omit if ECS Task Role) | **Yes** |
| `AWS_SECRET_ACCESS_KEY` | Secret for `reposphere-api-prod` (omit if ECS Task Role) | **Yes** |
| `SES_FROM` | `no-reply@<domain>` | No |
| `SMTP_URL` | `smtps://<smtp-user>:<smtp-pass>@email-smtp.<region>.amazonaws.com:465` | **Yes** |
| `REDIS_URL` | Optional on single instance; set `rediss://...` in Phase 4 | **Yes** |

### 4.3 Orphan-Sweep Scheduled Worker Env (`src/jobs/runOrphanSweep.ts`)
Set in **Render Cron Job / EventBridge ECS Task Env** using the dedicated **`reposphere-sweeper`** credentials:
- `MONGODB_URI` (`mongodb+srv://reposphere-sweeper:<pass>@...`) (**Secret**)
- `S3_BUCKET`, `S3_REGION` (leave `S3_ENDPOINT` **unset**)
- `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` for `reposphere-sweeper-prod` (**Secret**, omit if ECS Task Role)

> **Warning on `TRUST_PROXY`:** Behind Render (`1`) or an AWS ALB (`1`), leaving `TRUST_PROXY=false` attributes all traffic to the proxy IP — every visitor shares a single rate-limit bucket and one noisy client triggers `429` lockouts globally.

---

## 5. CI/CD, Backups & Real-AWS Smoke Test

### 5.1 CI/CD Flow
- GitHub Actions runs on every PR & push to `main`:
  - **Backend ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)):** `format:check`, `lint`, `typecheck`, MinIO-backed `test`, `build`, `npm audit --omit=dev --audit-level=high`, Gitleaks.
  - **Frontend (`VCS-Frontend/.github/workflows/ci.yml`):** `format:check`, `lint`, `typecheck`, `test`, `build`, `check:prod-bundle` (includes chunk byte-size budgets), Playwright preview `test:e2e`, full-flow Playwright E2E, `npm audit`, Gitleaks.
- Deploy API (`main` merge -> Render Deploy Hook / ECS image roll) with zero-downtime `GET /healthz` verification and `SIGTERM` graceful drain (`httpServer.close()` -> `disconnectDatabase()`). Deploy SPA automatically via Vercel `main` integration.

### 5.2 Backups & Restore
- **MongoDB:** Enable continuous Cloud Backups + 7-day PITR on `M10+`; while on `M0`, schedule periodic encrypted `mongodump` exports to a private backup bucket. Test quarterly by restoring into a staging cluster and verifying auth + commit reads.
- **S3 Blobs:** S3 **Versioning** + 30-day noncurrent retention protects immutable content-addressed objects (`repos/<repoId>/objects/<sha256>`). Restoring objects leaves commit SHA-256 verification intact.
- **Redis:** Treated as ephemeral cache / rate-limit state; no backup needed.

### 5.3 Real-AWS S3 Smoke-Test Script (Push -> Clone -> Byte-Identical Check)

```bash
#!/usr/bin/env bash
set -euo pipefail

: "${API_URL:?Set API_URL (e.g. https://api.reposphere.dev)}"
: "${OWNER:?Set OWNER (smoke-test username)}"
: "${REPO:?Set REPO (e.g. prod-s3-smoke)}"
: "${REPOSPHERE_TOKEN:?Export REPOSPHERE_TOKEN (short-lived repo:write PAT)}"
CLI="${CLI:-reposphere}"

TMP_BASE="$(mktemp -d)"
trap 'rm -rf "$TMP_BASE"' EXIT
export REPOSPHERE_CONFIG_DIR="$TMP_BASE/config"

echo "1) Verifying API /healthz..."
curl -fsS "${API_URL}/healthz" | grep -q '"status":"ok"'

echo "2) Logging in CLI cleanly via stdin..."
printf '%s\n' "$REPOSPHERE_TOKEN" | $CLI login --api "$API_URL" --token-stdin

echo "3) Creating private smoke repo (or reusing if 409)..."
curl -sS -o "$TMP_BASE/create.json" -w "%{http_code}" \
  -X POST "${API_URL}/api/v1/repos" \
  -H "Authorization: Bearer ${REPOSPHERE_TOKEN}" \
  -H "Content-Type: application/json" \
  -d "{\"name\":\"${REPO}\",\"description\":\"AWS S3 smoke test\",\"visibility\":\"private\"}" \
  | grep -Eq '^(201|409)$'

SRC_DIR="$TMP_BASE/src"
CLONE_DIR="$TMP_BASE/cloned"
mkdir -p "$SRC_DIR/nested"
printf '# AWS Smoke Test\nutc=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$SRC_DIR/README.md"
dd if=/dev/urandom bs=1024 count=32 of="$SRC_DIR/nested/sample.bin" status=none

echo "4) Init -> Add -> Commit -> Push to real AWS S3..."
(
  cd "$SRC_DIR"
  $CLI init --remote "${API_URL}/${OWNER}/${REPO}" --branch main
  $CLI add .
  $CLI commit -m "smoke: push to production S3"
  $CLI push main
)

echo "5) Fresh clone from production API + AWS S3..."
$CLI clone "${API_URL}/${OWNER}/${REPO}" "$CLONE_DIR"

echo "6) Verifying byte-identical file tree..."
diff -qr -x '.reposphere' "$SRC_DIR" "$CLONE_DIR"
echo "SMOKE TEST PASSED: real AWS S3 push & clone are byte-identical."
```

---

## 6. Post-Deploy Verification & Rollback Rehearsal Checklist

Run in order immediately after first production cutover:

1. **AWS S3 Smoke Test:** Export a short-lived `repo:write` PAT for your smoke user and run §5.3 (`SMOKE TEST PASSED`). Delete the smoke PAT afterward.
2. **One-Time Production Seed (Explicit Guard Flag Required):**
   - From a one-off Render Shell / ECS task with production env loaded, run:
     ```bash
     NODE_ENV=production npm run seed:demo -- --allow-production
     ```
     *(Or `ALLOW_PRODUCTION_SEED=true npm run seed:demo` — [`src/jobs/runSeedDemo.ts`](../src/jobs/runSeedDemo.ts) refuses production execution without one of these explicit flags.)*
   - Verify anonymous visitors see the seeded public demo repositories on `/` and `/explore`, and test registering an unverified user to confirm normal API routes still return `403` when creating public repos.
3. **Real-Browser Cookie, CORS & CSP Verification (`https://app.<domain>`):**
   - Sign in cleanly in Chrome DevTools -> verify `rs_session=1` has `Domain=.<domain>; SameSite=Lax; Secure` (readable in `document.cookie`), `rsp_refresh` is `HttpOnly; SameSite=Lax; Secure` scoped only to `api.<domain>`, and `localStorage` / `sessionStorage` remain empty.
   - Verify a preflight/GET from an unallowed origin fails with `403 CORS_ORIGIN_DENIED`, while `app.<domain>` succeeds cleanly with zero DevTools CSP errors.
4. **Live-URL Lighthouse Audits (Mobile Preset):**
   - Run Lighthouse against live production URLs: `https://app.<domain>/`, `/explore`, `/reposphere-demo/core-hash`, and its head commit page (`/commits/<hash>`), recording Performance/Accessibility/Best Practices/SEO.
5. **Rollback Rehearsal:**
   - **Frontend:** In Vercel **Deployments**, promote the previous green deployment -> verify `< 1 min` cutover and switch forward.
   - **Backend:** In Render **Events** / **Deploys** (or `aws ecs update-service --force-new-deployment`), trigger a redeploy of the prior commit/task revision -> verify zero errors during `SIGTERM` drain, `/healthz` passes, and redeploy current head.
   - **Forward-Compatibility Rule:** Keep DB schemas and indexes backward-compatible across `N` / `N-1`; S3 content-addressed blobs are immutable and Versioning restores accidental deletes.

---

## 7. Pre-Launch Checklist Mapped to `docs/deploy-gates.md`

| `docs/deploy-gates.md` Section | Status / Planned Enforcement | Owner |
|---|---|---|
| **§1 Legacy Routes & Socket.IO** | Legacy routes removed (`#40`); Socket.IO kept disabled until Phase 3.5 auth hardening. | Code |
| **§2 Orphan Sweep & S3 Lifecycle** | Hourly `npm run sweep:orphans` cron + S3 1-day abort-multipart lifecycle + Bucket Versioning + deletion retry. | Infra + Cron |
| **§3 Redis Rate Limiting & Cache** | Single-instance in-memory rate limits acceptable for launch; wire `REDIS_URL` before scaling `> 1` replica or Phase 4 BullMQ. | Infra (Phase 4) |
| **§4 DB `autoIndex: false` & Atlas TLS** | Disable runtime `autoIndex` in prod, sync indexes explicitly, confirm `IXSCAN`, use separate `reposphere-api` & `reposphere-sweeper` `readWrite` SRV users. | Code + Atlas |
| **§5 Auth, Cookies, Proxy, SES, IAM, CSP** | Strong secrets, `COOKIE_DOMAIN=.<domain>`, `TRUST_PROXY=1`/`2`, SES prod access, separate 90-day rotated IAM users (or AWS Task Role), HTTPS, exact `connect-src` CSP in `vercel.json`. | Host Env + AWS |
| **§6 Health/Readiness, Logs, k6** | `/healthz` wired (`/readyz` with Redis/S3/Mongo before HA), `pino` redaction confirmed, §6 post-deploy verification + k6 signed off. | Code + Ops |
