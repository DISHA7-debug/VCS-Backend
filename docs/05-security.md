# 05 - Security

## 1. Scope and approach

Security is treated as a feature with tests, not a checklist at the end. This document lists threats, required controls, and CI gates. Authentication details are in 04-auth.md.

## 2. Assets and trust boundaries

- **Assets:** user credentials and tokens, private repository contents, personal data (email), the S3 bucket and AWS credentials, database credentials.
- **Boundaries:** browser to API; CLI to API; CLI/browser to S3 through presigned URLs; API to MongoDB, Redis, S3, SES.
- **Attackers considered:** anonymous internet user; authenticated user attacking other users (IDOR); malicious repository contents (XSS, path tricks); stolen token holder; compromised dependency.

## 3. Threat model (STRIDE summary)

| Threat | Example | Primary controls |
|--------|---------|------------------|
| Spoofing | Forged JWT, stolen refresh token | Algorithm pinning, short TTL, rotation with reuse detection |
| Tampering | Modify another user's repo, forge a commit hash | Ownership checks, server-side hash verification |
| Repudiation | "I did not delete that repo" | Audit log |
| Information disclosure | Password hash in API response, private repo listing, S3 object guessing | DTO whitelisting, `select:false`, 404 for private, private bucket, presigned URLs |
| Denial of service | Login floods, huge uploads, expensive queries | Rate limits, size caps, pagination caps, query timeouts |
| Elevation of privilege | Calling update/delete on others' data, mass assignment | Central authorization, field whitelists |

## 4. Known vulnerabilities in the current code (fix in Phase 0 and 1)

| # | Issue | Fix |
|---|-------|-----|
| 1 | Empty auth middleware; all routes public | Implement `authenticate` and apply by default (public routes opt out explicitly) |
| 2 | IDOR on user, repo and issue update/delete | Ownership/role policy in service layer; tests |
| 3 | `populate("owner")` leaks hash and email | `select:false` on password; explicit populate fields; response DTOs |
| 4 | Private repos listed publicly | Visibility filter in every query |
| 5 | CORS `*` | Origin allowlist from env |
| 6 | Unauthenticated Socket.IO rooms | Authenticated handshake; server-derived rooms |
| 7 | No validation or rate limit | zod on all inputs; rate limiters |
| 8 | Token in `localStorage` | Memory access token plus httpOnly refresh cookie |
| 9 | Shared, unauthenticated S3 namespace | Per-repo prefix; presigned URLs issued only after authorization |

## 5. Required controls

### 5.1 Transport and headers
- HTTPS everywhere; HSTS in production.
- `helmet` defaults plus a strict `Content-Security-Policy` for the SPA (no inline scripts, `frame-ancestors 'none'`, `object-src 'none'`, `connect-src` limited to API and WebSocket origins, and deliberate `img-src 'self' data: https:` for user-supplied HTTPS avatars).
- **External avatar privacy & scheme control:** `avatarUrl` is strictly validated as `https://` on both the API (`PATCH /api/v1/me`) and UI, blocking `http://`, `javascript:`, and `data:` payloads and preventing mixed-content downgrades. Allowing arbitrary `https:` image origins still trades off a deliberate privacy consideration: loading a third-party avatar leaks the viewer's IP address, `User-Agent`, and viewing time to that remote host (mitigated partially with `Referrer-Policy: no-referrer` / `strict-origin-when-cross-origin` and initials fallback when unavailable, with an image proxy or S3-hosted uploads deferred until avatar uploads are built).
- `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`.
- `Cache-Control: no-store` on auth responses.

### 5.2 Input handling
- zod schema for every body, query and path parameter; reject unknown keys (`.strict()`).
- Prevent NoSQL operator injection: strip keys starting with `$` or containing `.` from user objects (for example `express-mongo-sanitize` or schema-level coercion to strings); never pass raw `req.body` or `req.query` into a Mongoose query.
- Mass assignment: build update objects from whitelisted fields only.
- Escape user input before using it in regular expressions; prefer text indexes. Set `maxTimeMS` on queries.
- JSON body limit 1 MB; reject deeply nested payloads.

### 5.3 Rate limiting and abuse control
- Tiers: strict (login, register, forgot/reset: for example 5-10 per 15 minutes per IP and per account), medium (refresh, push init), standard (reads).
- Store counters in Redis so limits hold across instances.
- Exponential backoff or temporary lockout after repeated failed logins.
- Cap pagination `limit`; cap number of notifications and tokens per user.

### 5.4 Repository content safety
- **Never render repository files as HTML.** Display as escaped text or via a syntax highlighter that escapes; inline text blobs return JSON (`application/json`) or `Content-Type: text/plain; charset=utf-8` on `?raw=1`, always with `X-Content-Type-Options: nosniff`. Serve downloads with `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`.
- **Path traversal:** validate every path in trees on the server and in the CLI (see hashing spec); on checkout/pull, resolve the target path and verify it stays inside the working directory; never follow symlinks outside it.
- **Size and count limits:** enforce at init (declared sizes), at presign (`contentLength` bounds check and S3 signed `ContentLength`), and at finalize (`HEAD` size check + bounded stream-back SHA-256 verification on providers without upload SHA-256 enforcement such as Azure Blob, immediately deleting mismatched/oversized objects and releasing quota).
- Do not execute or interpret uploaded content on the server.
- Markdown rendering (README, issues, comments) must be sanitized (for example DOMPurify) and links get `rel="noopener noreferrer"`.

### 5.5 Secrets and configuration
- No secrets in git. `.env` ignored; `.env.example` committed. Validate env with zod at startup and fail fast.
- Add **gitleaks** (or trufflehog) to CI and as a pre-commit hook; scan history once before making the repo public showcase.
- Rotate any credential that ever appeared in a repository, chat, or log.
- Use different secrets per environment. Prefer IAM roles over long-lived keys when hosting on AWS.
- Never log secrets, tokens, cookies, authorization headers or full request bodies; redact in the logger config.

### 5.6 Dependencies and supply chain
- Lockfiles committed; `npm ci` in CI.
- Dependabot or Renovate enabled; `npm audit --omit=dev` gate on high severity.
- Remove unnecessary packages (`body-parse`, `http`, `mongodb`, `aws-sdk` v2).
- Pin GitHub Actions to versions or SHAs; minimal `permissions:` on workflows.
- Docker images: official slim base, run as non-root, no secrets baked in.

### 5.7 Cloud Object Storage (`S3` / `R2` / `Azure Blob`) & Least Privilege

All storage backends share strict server-side key derivation (`repos/<repoId>/objects/<sha256>` after validating both ObjectId and SHA-256 format), short-lived upload/download URLs capped at `<= 600s` (`10m`), private bucket/container defaults (zero anonymous access), and minimal CORS rules restricted to `APP_URL` only if browser direct transfers are enabled (the CLI does not need storage CORS).

#### AWS S3 / Cloudflare R2
Bucket settings: Block Public Access (all four) ON; default encryption SSE-S3 (or SSE-KMS); versioning optional; no public ACLs; access logging optional.

Least-privilege IAM policy for the application identity (replace `BUCKET`):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ObjectAccess",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::BUCKET/repos/*"
    },
    {
      "Sid": "ListBucket",
      "Effect": "Allow",
      "Action": ["s3:ListBucket"],
      "Resource": "arn:aws:s3:::BUCKET",
      "Condition": { "StringLike": { "s3:prefix": ["repos/*"] } }
    }
  ]
}
```

#### Azure Blob Storage (`STORAGE_PROVIDER=azure`)
- Storage Account: **Allow Blob anonymous access = Disabled**, minimum TLS 1.2, HTTPS-only traffic (`SASProtocol.Https`), and shared key access disabled once Managed Identity is verified.
- Production authentication uses **Managed Identity (`DefaultAzureCredential`)** with **`Storage Blob Delegator`** on the storage account (to request User Delegation Keys) + **`Storage Blob Data Contributor`** scoped to the dedicated private container — **no storage account keys or connection strings in production** (env validation rejects `AZURE_STORAGE_CONNECTION_STRING` when `NODE_ENV=production`). The User Delegation Key is cached and refreshed 5 minutes before expiry (never one request per URL).
- Upload SAS tokens are single-blob scoped (`sr=b`), grant `w` (write-only) permissions, and expire within `<= 300s`; download SAS tokens are single-blob scoped (`sr=b`), grant `r` (read-only) permissions, and expire within `<= 300s`.
- **Upload size trade-off (explicit):** Unlike S3/R2 signed `ContentLength` + `x-amz-checksum-sha256`, Azure SAS signatures cannot enforce max `Content-Length` or payload SHA-256 on `Put Blob` (`Content-MD5` / `x-ms-content-crc64` only). Consequently, `push/init` caps exposure via `MAX_PENDING_PUSH_SESSIONS_PER_USER` and per-user `pushInit` rate limits, `push/finalize` verifies exact length via `HEAD` and streams new blobs back within bounded size limits to verify SHA-256 (deleting oversize/mismatched blobs, releasing reserved quota, and logging/counting `reposphere_blob_oversize_rejections_total`), and the scheduled orphan sweep removes any abandoned objects after the grace period.

Account hygiene: MFA on root/admin accounts; no root access keys; billing budget alerts; separate identities per service/environment.

### 5.8 Database and infrastructure
- MongoDB user with least privilege (readWrite on the app database only). Strong generated password.
- Network access restricted as tightly as the host allows; if you must open to all IPs for a hosted demo, rely on strong credentials and TLS and document the trade-off.
- Redis not exposed publicly; password or private network.
- Backups: Atlas backups where available, or a documented export script for the demo data.

### 5.9 Privacy
- Return the minimum user data publicly (username, avatar, bio, counts). Email visible only to the owner.
- Account deletion removes or anonymizes the user's data and revokes all tokens.
- Do not put PII in logs; truncate IPs in the sessions UI.

### 5.10 Frontend
- No tokens in `localStorage` or `sessionStorage`.
- Avoid `dangerouslySetInnerHTML`; if unavoidable, sanitize.
- Handle 401 by one refresh attempt, then redirect to login.
- Error messages shown to users are generic; details go to logs and Sentry.

## 6. Security testing

### Automated (CI gates)
- Unit and integration tests for every auth and authorization rule (see 04-auth.md checklist).
- IDOR test matrix: for each mutating endpoint, user B cannot change user A's resource.
- Response snapshot test asserting no `passwordHash`, token hash or email leaks on public endpoints.
- Path validation tests (`../`, absolute, NUL, reserved names, very long paths).
- `npm audit`, gitleaks, ESLint security plugin, TypeScript strict.
- Optional: OWASP ZAP baseline scan against the Docker-compose stack.

### Manual before release
- Walk the OWASP Top 10 against the running app and record findings.
- Attempt JWT tampering, refresh reuse, CORS misuse and oversized uploads.

## 7. OWASP Top 10 (2021) mapping

| Category | Where addressed |
|----------|-----------------|
| A01 Broken Access Control | Policy module, IDOR tests, 404 for private |
| A02 Cryptographic Failures | argon2id/bcrypt, TLS/HSTS, hashed tokens, S3 encryption |
| A03 Injection | zod, mongo-sanitize, no raw queries, escaped regex |
| A04 Insecure Design | Threat model, hash verification, limits |
| A05 Security Misconfiguration | helmet, CORS allowlist, env validation, private bucket |
| A06 Vulnerable Components | Dependabot, audit gate, dependency cleanup |
| A07 Identification and Authentication Failures | Rotation, reuse detection, rate limits, MFA-ready design |
| A08 Software and Data Integrity | Content hashing, lockfiles, pinned CI actions |
| A09 Logging and Monitoring Failures | Structured logs, audit log, Sentry, alerts |
| A10 SSRF | No server-side fetch of user-supplied URLs; if webhooks are added, block private IP ranges |

## 8. Incident basics
- Keep a short runbook: rotate JWT secrets (invalidates sessions), rotate DB and AWS credentials, revoke all refresh families, review audit log.
- Provide a `SECURITY.md` in the repo with a contact for responsible disclosure.
