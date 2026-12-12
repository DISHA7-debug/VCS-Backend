# RepoSphere Production Deployment Plan

> **Status:** Planning document only — **do not execute** until all human account/secret prerequisites below are provisioned in their respective host dashboards and every blocking gate in [`docs/deploy-gates.md`](./deploy-gates.md) is checked off.  
> **Security Rule:** Never commit secrets, tokens, connection strings, or AWS credentials to git or paste them into chat logs. Enter every secret directly inside your hosting provider's encrypted environment variable UI.

---

## 1. Architecture & Same-Site Domain Layout

Host the React SPA and Express API as peer subdomains under a single registrable domain (example: `reposphere.dev`):

| Surface | Hostname | Provider | Purpose |
|---|---|---|---|
| **Frontend (SPA)** | `app.reposphere.dev` | Vercel (Static SPA) | Built Vite `dist/` assets with strict CSP headers (`vercel.json`) |
| **Root redirect** | `reposphere.dev` | Vercel / DNS redirect | `308` permanent redirect to `https://app.reposphere.dev` |
| **Backend API** | `api.reposphere.dev` | Render Web Service or AWS ECS Fargate | Stateless Node.js 26 API (`npm start` -> `dist/src/server.js`) |
| **Maintenance Worker** | *(No public hostname)* | Render Cron Job / AWS EventBridge Scheduled Task | Runs `npm run sweep:orphans` (or Phase 4 BullMQ worker) |
| **Object Storage** | *(Private S3 bucket)* | AWS S3 | Presigned `PUT`/`GET` blob transfers under `repos/<repoId>/objects/<sha256>` |
| **Database** | *(Atlas cluster)* | MongoDB Atlas | Metadata, users, commits, trees, refs, push sessions, issues |
| **Cache / Rate Limits** | *(Managed Redis)* | Upstash Redis / Render Key Value / ElastiCache | Shared rate-limit counters, `tokenVersion` cache, Phase 4 BullMQ |
| **Transactional Email** | `no-reply@reposphere.dev` | AWS SES | Email verification & password reset links |

### DNS Records (`USER ACTION REQUIRED`)

Create these records at your DNS registrar (Cloudflare, Route 53, Namecheap, etc.):

| Type | Name / Host | Target | Proxy / Notes |
|---|---|---|---|
| `CNAME` | `app` | `cname.vercel-dns.com` | DNS-only during TLS issuance |
| `A` / `ALIAS` | `@` (apex) | `76.76.21.21` (Vercel apex) | Redirect `@` -> `https://app.<domain>` in Vercel |
| `CNAME` | `api` | `<render-service>.onrender.com` or `<alb-dns>` | Terminate TLS at host edge / ALB |
| `TXT` / `CNAME` | SES DKIM / SPF / DMARC | Provided by AWS SES Console | Required before leaving SES sandbox |

### Why Same-Site Subdomains Matter (`COOKIE_DOMAIN` & `SameSite=Lax`)
- Putting the SPA on `app.<domain>` and API on `api.<domain>` keeps both under one registrable site (`<domain>`), so `SameSite=Lax` cookies work without third-party cookie restrictions.
- Setting `COOKIE_DOMAIN=.<domain>` scopes the non-secret hint cookie `rs_session=1` to `.<domain>` so the frontend can read it before calling `/api/v1/auth/refresh`, while `rsp_refresh` (`HttpOnly`, `SameSite=Lax`, `Secure`) remains host-only to `api.<domain>`.

---

## 2. Hosting Choices & Monthly Cost Estimates

### Frontend (`VCS-Frontend`)
- **Vercel Hobby (`$0/mo`, non-commercial/demo)** or **Vercel Pro (`$20/seat/mo`, commercial/production)**: Global edge CDN, automatic preview deployments per PR, instant rollbacks, header rules in `vercel.json`.

### Backend API & Scheduled Worker (`VCS-Backend`)
| Option | Setup | Estimated Monthly Cost | Notes |
|---|---|---|---|
| **Option A — Render (Recommended MVP / Staging)** | Web Service (`Starter` or `Standard`) + Render Cron Job (`npm run sweep:orphans`) | **Starter:** `$7/mo` API + `$1/mo` min Cron (spins down on Free; Starter stays warm)<br>**Standard:** `$25/mo` (2 GB RAM, `0.5`–`1` CPU, zero cold start) + `$1`–`$5/mo` Cron | Simple Git-push / deploy-hook CI/CD, managed TLS, `TRUST_PROXY=1` |
| **Option B — AWS ECS Fargate + ALB (Production AWS-native)** | Fargate task (`0.25–0.5 vCPU`, `0.5–1 GB RAM`) behind Application Load Balancer + EventBridge ECS scheduled task | `$32`–`$55/mo` (ALB `~$16–$22/mo` + Fargate `~$12–$25/mo` + CloudWatch/ECR `~$4–$8/mo`) | Native IAM Task Role (eliminates static `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`), `TRUST_PROXY=1` (ALB only) or `2` (CloudFront + ALB) |

### Managed Data Stores
| Service | Demo / Low-Traffic Tier | Production HA Tier |
|---|---|---|
| **MongoDB Atlas** | `M0` Sandbox (`$0/mo`, 512 MB storage, shared RAM, no automated backups) | `M10` Dedicated (`~$57/mo`, 10 GB storage, automated snapshots + PITR) |
| **AWS S3** (`reposphere-blobs-prod`) | `~$0.023/GB-mo` + transfer (`< $2/mo` for demo workloads) | Same pay-as-you-go (`$0.023/GB-mo` Standard) |
| **Upstash Redis** (or Render Key Value) | Pay-as-you-go / Free (`$0`–`$10/mo`, TLS `rediss://`) | Fixed `$10`–`$25/mo` dedicated / Multi-AZ (`noeviction` policy) |
| **AWS SES** | `~$0.10 / 1,000 emails` (`< $1/mo`) | Same (`< $1/mo` + optional dedicated IP only at high volume) |
| **Total Monthly Cost** | **MVP / Beta (`Vercel Hobby + Render Starter + Atlas M0 + Upstash + S3/SES`):** **`~$10–$20/mo`** | **Production HA (`Vercel Pro + Render Std/ECS + Atlas M10 + Paid Redis + S3/SES`):** **`~$95–$130/mo`** |

---

## 3. Infrastructure Setup & Least-Privilege Configs

### 3.1 MongoDB Atlas (`USER ACTION REQUIRED`)
1. Create an Atlas project (e.g., `reposphere`) and provision an **`M0`** (beta) or **`M10`** (production) cluster in the same AWS region as your API & S3 bucket (e.g., `us-east-1` or `ap-south-1`).
2. Under **Database Access**, create a dedicated app user (e.g., `reposphere-app`) with **Built-in Role -> `readWrite` on database `reposphere` only** (never grant `atlasAdmin` or cluster-wide roles).
3. Under **Network Access**, restrict IP access to your API host's static outbound IPs (or AWS VPC Peering / PrivateLink on `M10+`). If using dynamic PaaS egress initially, document the temporary exception and enforce strong credentials + TLS (`mongodb+srv://`).
4. **Indexes & `autoIndex: false`:** Per [`docs/06-backend-scaling.md`](./06-backend-scaling.md) and [`docs/deploy-gates.md`](./deploy-gates.md), disable runtime `autoIndex` in production (code release gate before cutover) and run an explicit index sync against Atlas (`db.collection.syncIndexes()`) before shifting traffic, verifying query plans (`explain()`) use `IXSCAN`.
5. **Store secret:** Paste the full SRV connection string into the API host and Worker host env settings as `MONGODB_URI`.

### 3.2 AWS Account Hygiene, S3 Bucket & IAM Policy (`USER ACTION REQUIRED`)
1. Root AWS Hygiene: enable MFA on root and IAM admin users, delete any root access keys, and create a `$10 USD` AWS Budgets alert.
2. Create private S3 bucket `reposphere-blobs-prod` in `S3_REGION` (e.g., `us-east-1`):
   - **Block Public Access:** Enable all 4 **Block All Public Access** checkboxes.
   - **Default Encryption:** Server-side encryption with Amazon S3 managed keys (**SSE-S3 / AES256**).
   - **Bucket Versioning:** Enable versioning for accidental-deletion / incident recovery.
   - **Lifecycle Rules:**
     1. Abort incomplete multipart uploads after **1 day** (`24h`).
     2. Delete noncurrent object versions after **30 days** (prevents unbounded version storage cost).
   - **S3 CORS:** Not needed for CLI (`push`/`pull`/`clone`) or presigned browser downloads. Add a minimal `PUT`/`GET` rule scoped strictly to `APP_URL` only if browser-direct uploads are introduced later.
3. Create IAM role (ECS Task Role) or IAM user (`reposphere-api-prod`) with **only** this scoped inline policy (replace `YOUR_BUCKET_NAME` and optionally attach `ses:SendEmail` on your verified SES identity):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "RepoObjectAccess",
      "Effect": "Allow",
      "Action": [
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject"
      ],
      "Resource": "arn:aws:s3:::YOUR_BUCKET_NAME/repos/*"
    },
    {
      "Sid": "RepoPrefixList",
      "Effect": "Allow",
      "Action": ["s3:ListBucket"],
      "Resource": "arn:aws:s3:::YOUR_BUCKET_NAME",
      "Condition": {
        "StringLike": {
          "s3:prefix": ["repos/*"]
        }
      }
    }
  ]
}
```

> Note: `s3:HeadObject` in AWS IAM is governed by the `s3:GetObject` action permission, so `s3:GetObject` + `s3:ListBucket` covers `HeadObjectCommand` and existence checks.  
> **Store secrets:** If using an IAM user outside AWS IAM roles, save `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` solely in the API and Worker host env panels.

### 3.3 AWS SES (`USER ACTION REQUIRED`)
1. In AWS SES (same or supported region), create a **Domain Identity** for `<domain>` (e.g., `reposphere.dev`) and publish the generated **DKIM** (`CNAME`), **SPF** (`TXT`), and **DMARC** (`TXT`) DNS records.
2. Request **Production Access** (exit SES Sandbox) before allowing public signups to unverified email addresses.
3. Generate **SES SMTP credentials** in the SES console (`SMTP Settings -> Create SMTP credentials`).
4. Set `SES_FROM=no-reply@<domain>` and `SMTP_URL=smtps://<smtp-user>:<smtp-pass>@email-smtp.<region>.amazonaws.com:465` in the API host env panel. Keep `REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS=true`.

### 3.4 Redis (`USER ACTION REQUIRED`)
1. Provision a TLS-enabled Redis instance (Upstash Redis or Render Key Value) with an eviction policy configured conservatively (`noeviction` once Phase 4 BullMQ queues are active so job metadata is never evicted).
2. Store `REDIS_URL=rediss://default:<password>@<host>:<port>` in the API and Worker host env panels.
3. Before multi-replica API scaling (`> 1` instance), enable the shared Redis store for `express-rate-limit` and `tokenVersion` cache invalidation per [`docs/deploy-gates.md`](./deploy-gates.md).

---

## 4. Environment Variables Per Service

### 4.1 Frontend (`VCS-Frontend` — Vercel Project -> Settings -> Environment Variables)

| Variable | Example Production Value | Notes |
|---|---|---|
| `VITE_API_URL` | `https://api.reposphere.dev` | Injected at Vite build time; rebuild required when changed |

Also update [`vercel.json`](../../VCS-Frontend/vercel.json) `Content-Security-Policy` `connect-src` for production lock-down from `'self' https:` to `'self' https://api.<domain>` before general release.

### 4.2 Backend API (`VCS-Backend` — Render / ECS Task Env)

All variables validated by [`src/config/env.ts`](../src/config/env.ts):

| Variable | Required | Value / Format | Secret? | Where Set |
|---|---|---|---|---|
| `NODE_ENV` | Yes | `production` | No | API Host Env |
| `PORT` | Yes | `3002` (or host-assigned `$PORT`) | No | API Host Env |
| `APP_URL` | Yes | `https://app.<domain>` | No | API Host Env |
| `API_URL` | Yes | `https://api.<domain>` | No | API Host Env |
| `CORS_ORIGINS` | Yes | `https://app.<domain>` | No | API Host Env |
| `COOKIE_DOMAIN` | **Yes (Prod)** | `.<domain>` (e.g., `.reposphere.dev`) | No | API Host Env |
| `TRUST_PROXY` | **Yes (Prod)** | `1` (Render / single AWS ALB) or `2` (CloudFront + ALB); `false` local only | No | API Host Env |
| `MONGODB_URI` | Yes | `mongodb+srv://<user>:<pass>@<cluster>.mongodb.net/reposphere?retryWrites=true&w=majority` | **Yes** | API Host Env |
| `JWT_ACCESS_SECRET` | Yes | 64-char hex (`openssl rand -hex 32`) | **Yes** | API Host Env |
| `REFRESH_TOKEN_PEPPER` | Yes | Distinct 64-char hex (`openssl rand -hex 32`) | **Yes** | API Host Env |
| `ACCESS_TOKEN_TTL` | No | `15m` | No | API Host Env |
| `REFRESH_TOKEN_TTL_DAYS` | No | `30` | No | API Host Env |
| `REFRESH_RACE_WINDOW_MS` | No | `10000` | No | API Host Env |
| `REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS` | No | `true` | No | API Host Env |
| `S3_BUCKET` | Yes | `reposphere-blobs-prod` | No | API Host Env |
| `S3_REGION` | Yes | `us-east-1` | No | API Host Env |
| `S3_ENDPOINT` | **Unset** | *(Leave empty/unset so AWS SDK uses real AWS S3)* | No | — |
| `AWS_ACCESS_KEY_ID` | If not IAM Role | IAM user access key | **Yes** | API Host Env |
| `AWS_SECRET_ACCESS_KEY` | If not IAM Role | IAM user secret key | **Yes** | API Host Env |
| `REDIS_URL` | Yes | `rediss://...` | **Yes** | API Host Env |
| `SES_FROM` | Yes | `no-reply@<domain>` | No | API Host Env |
| `SMTP_URL` | Yes | `smtps://<user>:<pass>@email-smtp.<region>.amazonaws.com:465` | **Yes** | API Host Env |
| `REPO_QUOTA_BYTES` | No | `104857600` (`100 MiB`) | No | API Host Env |
| `USER_QUOTA_BYTES` | No | `524288000` (`500 MiB`) | No | API Host Env |
| `LOG_LEVEL` | No | `info` | No | API Host Env |

> **Critical `TRUST_PROXY` warning:** Without `TRUST_PROXY` matching your edge proxy hops behind a reverse proxy or ALB, Express attributes all traffic to the proxy IP — every visitor shares a single rate-limit bucket and one noisy user can trigger global `429` lockouts.

### 4.3 Maintenance Worker (`npm run sweep:orphans` — Render Cron / ECS Scheduled Task)

Runs hourly (`0 * * * *`). Variables validated by [`src/jobs/runOrphanSweep.ts`](../src/jobs/runOrphanSweep.ts):

- `MONGODB_URI` (**Secret**, same Atlas URI)
- `S3_BUCKET`, `S3_REGION` (and leave `S3_ENDPOINT` unset)
- `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (**Secret**, omit if using ECS IAM Task Role)

---

## 5. CI/CD Flow

### 5.1 Pre-Merge & `main` Verification (GitHub Actions)
- **Backend ([`.github/workflows/ci.yml`](../.github/workflows/ci.yml)):** `format:check` -> `lint` -> `typecheck` -> `test` (Vitest with ephemeral MinIO service container) -> `build` -> `npm audit --omit=dev --audit-level=high` -> Gitleaks secret scan.
- **Frontend (`VCS-Frontend/.github/workflows/ci.yml`):** `format:check` -> `lint` -> `typecheck` -> `test` -> `build` -> `check:prod-bundle` -> `test:e2e` (Playwright built preview) -> `npm audit --omit=dev --audit-level=high` -> Gitleaks.

### 5.2 Deployment Flow
1. Pull request merges to `main` only after all CI checks are green.
2. **Backend deploy:**
   - Run `npm run build` (`@reposphere/core`, `@disha7-debug/reposphere`, and root `dist/`).
   - Apply/verify Atlas indexes cleanly before routing traffic (`autoIndex: false` in prod).
   - Trigger Render Deploy Hook or push container image to ECR & update ECS service (`npm start`).
   - Host runs readiness/health check against `GET /healthz` (and `GET /readyz` once implemented per release gate §6) before draining old instance via `SIGTERM` (`server.close()` + `disconnectDatabase()`).
3. **Frontend deploy:**
   - Vercel builds `VCS-Frontend` from `main` using `VITE_API_URL=https://api.<domain>`, deploys `dist/` with `vercel.json` headers (`Content-Security-Policy`, `Referrer-Policy`, `X-Content-Type-Options`).

---

## 6. Backup & Restore Plan

| Component | Backup Strategy | Restore / Recovery Test |
|---|---|---|
| **MongoDB Atlas** | On `M10+`, enable continuous Cloud Backups (daily snapshots + 7-day Point-in-Time Recovery window). On `M0`, run scheduled `mongodump` exports to a private encrypted S3 backup bucket (`reposphere-db-backups`). | Restore snapshot to a staging cluster, point staging API at restored URI, verify user login & commit lookup succeed. |
| **AWS S3 Blobs** | S3 **Versioning** enabled on `reposphere-blobs-prod`; noncurrent object versions retained for 30 days before lifecycle deletion. Blobs are immutable and content-addressed by SHA-256. | Restore accidentally deleted keys via `DeleteMarker` removal; verify integrity on download because `CLI` verifies SHA-256 hashes of every downloaded blob. |
| **Redis** | Ephemeral cache and rate-limit state; **no backup required**. | Rebuilds automatically after restart/failover. |

---

## 7. Real-AWS Smoke Test Script (Run After Production Cutover)

Run this from a clean temp workspace **using a test account PAT (`repo:write`) passed via `REPOSPHERE_TOKEN`** (never commit or echo the token into logs). Verifies API health, S3 presigned upload, finalize commit creation, clean `clone`, and byte-identical directory contents:

```bash
#!/usr/bin/env bash
set -euo pipefail

# Required caller inputs:
#   API_URL="https://api.reposphere.dev"
#   OWNER="your-smoke-username"
#   REPO="prod-s3-smoke"
#   export REPOSPHERE_TOKEN="rsp_..."
#   CLI="node /path/to/VCS-Backend/cli/dist/cli.js"   # or `reposphere` once published

: "${API_URL:?Set API_URL (e.g. https://api.reposphere.dev)}"
: "${OWNER:?Set OWNER}"
: "${REPO:?Set REPO}"
: "${REPOSPHERE_TOKEN:?Export REPOSPHERE_TOKEN (short-lived repo:write PAT)}"
CLI="${CLI:-reposphere}"

TMP_BASE="$(mktemp -d)"
trap 'rm -rf "$TMP_BASE"' EXIT
export REPOSPHERE_CONFIG_DIR="$TMP_BASE/config"

echo "1) Checking API /healthz..."
curl -fsS "${API_URL}/healthz" | grep -q '"status":"ok"'

echo "2) Authenticating CLI via stdin token..."
printf '%s\n' "$REPOSPHERE_TOKEN" | $CLI login --api "$API_URL" --token-stdin

echo "3) Creating test repo (or ignoring if it already exists)..."
curl -sS -o "$TMP_BASE/create.json" -w "%{http_code}" \
  -X POST "${API_URL}/api/v1/repos" \
  -H "Authorization: Bearer ${REPOSPHERE_TOKEN}" \
  -H "Content-Type: application/json" \
  -d "{\"name\":\"${REPO}\",\"description\":\"AWS S3 smoke test\",\"visibility\":\"private\"}" \
  | grep -Eq '^(201|409)$'

SRC_DIR="$TMP_BASE/src"
CLONE_DIR="$TMP_BASE/cloned"
mkdir -p "$SRC_DIR/nested"
printf '# Smoke Repo\nverified-utc=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$SRC_DIR/README.md"
dd if=/dev/urandom bs=1024 count=32 of="$SRC_DIR/nested/binary-sample.bin" status=none

echo "4) Init, commit, and push to real S3-backed API..."
(
  cd "$SRC_DIR"
  $CLI init --remote "${API_URL}/${OWNER}/${REPO}" --branch main
  $CLI add .
  $CLI commit -m "smoke: initial push against production AWS S3"
  $CLI push main
)

echo "5) Cloning into fresh directory..."
$CLI clone "${API_URL}/${OWNER}/${REPO}" "$CLONE_DIR"

echo "6) Verifying byte-identical file tree..."
diff -qr -x '.reposphere' "$SRC_DIR" "$CLONE_DIR"
echo "SMOKE TEST PASSED: pushed and cloned files are byte-identical."
```

---

## 8. Rollback Plan

1. **Frontend Rollback (`< 1 min`):** In Vercel Dashboard -> **Deployments**, click **Promote to Production** on the last known-good commit deployment.
2. **Backend Rollback (`1–3 min`):** Redeploy the previous healthy commit/container tag in Render or ECS Task Definition (`aws ecs update-service --force-new-deployment` with prior revision).
3. **Database Compatibility Rule:** All schema & index migrations MUST stay backward-compatible across `N` and `N-1` releases (never drop or rename an actively read field/index in the same PR that changes application code).
4. **S3 Blob Safety:** Object writes are content-addressed and immutable (`repos/<repoId>/objects/<sha256>`); rolling back the API never invalidates older blobs, and **S3 Versioning** allows restoring objects even if a sweeper bug occurs.

---

## 9. Human Action Checklist (`USER ACTION REQUIRED`)

These steps require your own accounts, domain ownership, or secret entry — enter credentials **only** inside the host dashboard:

1. **DNS & Custom Domain:** Register/use `<domain>`, point `app.<domain>` (Vercel), `api.<domain>` (Render/AWS ALB), and `@` apex redirect.
2. **MongoDB Atlas:** Create account/project/cluster, create `reposphere-app` (`readWrite` on `reposphere`), configure Network Access, paste `MONGODB_URI` into **API Host Env** & **Worker Host Env**.
3. **AWS Account, S3 & IAM:** Enable MFA + billing alert, create `reposphere-blobs-prod` (Block Public Access ON, SSE-S3, Versioning, 24h abort-multipart lifecycle), create IAM role/user with policy in §3.2, paste `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` into **API Host Env** & **Worker Host Env** (if not on ECS IAM Role).
4. **AWS SES:** Verify sender domain (`DKIM`/`SPF`/`DMARC`), request SES production access, generate SMTP credentials, paste `SMTP_URL` & `SES_FROM` into **API Host Env**.
5. **Upstash / Managed Redis:** Create TLS Redis instance, paste `REDIS_URL` into **API Host Env**.
6. **App Cryptographic Secrets:** Generate two distinct random values locally (`openssl rand -hex 32`) and paste into **API Host Env** as `JWT_ACCESS_SECRET` and `REFRESH_TOKEN_PEPPER`.
7. **Cookie & Proxy Topology:** Set `COOKIE_DOMAIN=.<domain>` and `TRUST_PROXY=1` (or `2` behind CloudFront+ALB) in **API Host Env**.
8. **Vercel Env & Build:** Set `VITE_API_URL=https://api.<domain>` in **Vercel Project Settings -> Environment Variables**, and tighten `vercel.json` `connect-src` to `https://api.<domain>`.

---

## 10. Pre-Launch Checklist Mapped to `docs/deploy-gates.md`

| `docs/deploy-gates.md` Gate | Implementation / Verification Action | Target Owner |
|---|---|---|
| **§1 Legacy Routes & Socket.IO** | Legacy pre-v1 routes already removed (`#40`); keep Socket.IO disabled until Phase 3.5 auth hardening. | Code (Done / Verified) |
| **§2 Orphan Sweep & S3 Lifecycle** | Deploy hourly cron `npm run sweep:orphans` (§4.3) + configure S3 24h abort-multipart lifecycle + verify `deletePrefix` deletion retry. | Infra + Cron |
| **§3 Redis Rate Limiting & Cache** | Wire shared Redis store (`REDIS_URL`) for `express-rate-limit` & `tokenVersion` cache invalidation before scaling `> 1` API instance. | Code + Infra |
| **§4 DB `autoIndex: false` & TLS** | Enforce `autoIndex: false` in production, run explicit index creation, verify `IXSCAN` via `explain()`, connect with Atlas `readWrite` SRV TLS user. | Code + Atlas |
| **§5 Auth, Cookies, Proxy, SES, IAM, CSP** | Set strong `JWT_ACCESS_SECRET` / `REFRESH_TOKEN_PEPPER`, `COOKIE_DOMAIN=.<domain>`, `TRUST_PROXY`, AWS SES prod access, IAM policy (§3.2), HTTPS only, and production CSP (`vercel.json`). | Host Env + AWS |
| **§6 Health/Readiness, Logs, k6** | Wire orchestrator probe to `/healthz` (plus implement `/readyz` checking Mongo+S3+Redis), verify `pino` redaction, run §7 smoke test & confirm CI + k6 report signed off. | Code + Ops |
