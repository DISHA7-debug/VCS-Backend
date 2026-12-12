# RepoSphere — Interview Talking Points

Architecture, security, protocol, and operations walkthroughs covering everything built across Phases 0–2, Frontend PR 3, and Deployment Hardening.

---

## 1. How Blobs, Trees, and Commits Are Hashed (`@reposphere/core`)

- **Content-addressed storage (just like Git):** Every file, directory snapshot, and commit gets a SHA-256 fingerprint derived strictly from its bytes/metadata.
- **Blob hash:** `sha256(raw file bytes)`. Unchanged files share the same SHA-256 hash and are stored once per repository.
- **Tree hash:** Every path is validated (relative, forward slashes only, no `..`, no NUL/control characters, max 1024 bytes, `.reposphere` forbidden), modes are whitelisted (`100644` regular file or `100755` executable), entries are sorted by **raw UTF-8 byte order** (`Buffer.compare` — avoiding OS/locale differences between Windows, macOS, and Linux), joined as `"<mode> <path> <blobHash>"` with `\n`, and hashed.
- **Commit hash:** `sha256("tree <treeHash>\nparent <parentHash>\nauthor <name> <<email>> <unixSeconds>\n\n<message>")`.
  - Author names and emails reject `\n`, `\r`, `\0`, `<`, and `>` and enforce strict length caps so nobody can inject spoofed `parent` headers or extra `\n\n` sections.
  - Both the CLI (`@disha7-debug/reposphere`) and backend import `@reposphere/core`, and the backend **always recomputes** tree and commit hashes on `/push/finalize` instead of trusting client claims.

---

## 2. Authentication Flows, Email Verification & Scoped PATs

- **Registration & anti-enumeration:** Signing up with an already-registered verified email returns a neutral `202` response and notifies the existing owner out-of-band instead of leaking account existence; new accounts with a fresh email get signed in and receive a Mailpit/SES verification link.
- **Single-use hashed action tokens (`ActionToken`):** Email verification and password-reset tokens are generated cryptographically, stored only as hashes with short TTLs, and deleted/invalidated on first use. On the frontend (`VerifyEmailPage` / `ResetPasswordPage`), a `useLayoutEffect` immediately strips `?token=` via `window.history.replaceState` before firing the POST request so tokens do not leak via `Referer` headers or browser history reloads.
- **Verified-email guard:** Creating or publishing public repositories requires `emailVerified: true` (enforced via `REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS=true`; only the seed script bypasses this internally outside API routes).
- **Password reset & logout-all (`tokenVersion`):** Resetting a password or invoking `/auth/logout-all` revokes all refresh families and increments `User.tokenVersion`, invalidating already-issued `15m` JWTs immediately.
- **Personal Access Tokens (`rsp_`):** Formatted as `rsp_<8-char prefix>_<48-char random hex>`. Displayed once at creation (and cleared from React modal/route state on close/navigation), stored as HMAC-SHA256 `tokenHash`, scoped (`repo:read`, `repo:write`, `user:read`), and blocked from `/api/v1/me/tokens` and `/api/v1/me/sessions` (`JWT_REQUIRED` — a leaked PAT cannot mint new PATs or revoke browser sessions).

---

## 3. Refresh Rotation, Race Tolerance & Rate-Limit Protection

- **Zero persistent browser storage:** Short-lived JWT access tokens (`15m`) live exclusively in React memory (`localStorage` and `sessionStorage` stay empty); refresh tokens live in an `HttpOnly; SameSite=Lax; Path=/api/v1/auth` cookie (`rsp_refresh`).
- **Rotation + reuse detection:** Every `/auth/refresh` call atomically claims the active refresh token (`replacedBy: null, revokedAt: null`), marks `replacedBy = newHash`, and issues a successor under the same `familyId`. Replaying a previously rotated token triggers `401 REFRESH_REUSE_DETECTED`, revokes the **entire token family**, clears cookies, and writes an `AuditLog` entry.
- **Refresh race tolerance (`REFRESH_RACE_WINDOW_MS`, default `10s`):** Concurrent browser tabs or React StrictMode double-mounts can occasionally submit the just-rotated token milliseconds apart. Within the short race window, matching the replaced predecessor returns the active successor cleanly instead of false-positive family revocation, paired on the frontend with an **in-process single-flight promise** and cross-tab **Web Locks** coordination (`BroadcastChannel` notifies sibling tabs on logout).
- **`rs_session` hint cookie + refresh rate limiting:** Because `/auth/refresh` on an unauthenticated cold visit would trigger noisy `401` console errors, the backend maintains a non-secret `rs_session=1` hint cookie alongside `rsp_refresh` (cleared on logout, logout-all, reuse revocation, and password reset). The frontend skips startup refresh when `rs_session` is absent. Meanwhile, the `/auth/refresh` limiter configures `skipSuccessfulRequests: true` with a strict failure cap so normal reloads never trigger 429 lockouts while brute-force token probing is throttled.

---

## 4. Two-Phase Push Protocol & Direct-to-S3 Presigned URLs

- **Zero binary bytes through the Express API:** Both uploads (CLI `push`) and downloads (CLI `pull`/`clone`, UI file download) use short-lived S3 presigned URLs (`<= 600s`) directly between client and MinIO/AWS S3 (`Block All Public Access` enabled, UI links opened with `rel="noopener noreferrer"`).
- **Phase 1 — `POST /api/v1/repos/:owner/:name/push/init`:**
  1. Client submits `{ branch, expectedOldHead, commits, manifestBlobs }`.
  2. Server validates collaborator/owner write permissions, checks `Branch.head === expectedOldHead`, deduplicates against `RepoBlob` so already-stored blobs are never uploaded twice, atomically reserves quota in a persistent `PushSession` (status `"pending"`), and returns batched presigned `PUT` URLs with exact content-length constraints for missing blobs only.
- **Direct Upload:** CLI uploads missing blobs straight to S3 concurrently and verifies hashes locally before requesting finalize.
- **Phase 2 — `POST /api/v1/repos/:owner/:name/push/finalize`:**
  1. Server claims the `PushSession` atomically (`"pending"` -> `"finalizing"`).
  2. Calls S3 `HeadObject` on every missing blob to confirm real presence and exact `sizeBytes`, enforces `HEAD` / tree / commit limits and `@reposphere/core` hash recomputation, writes `RepoBlob` & `Commit` docs, runs CAS branch update, marks session `"finalized"`, and increments `ActivityDaily` (`UTC` day) + `Repository.sizeBytes`.

---

## 5. CAS Branch Updates, Same-Actor Concurrency & Quotas

- **Compare-and-Swap (`expectedOldHead`):** Instead of read-then-write (lost update race), `BranchModel.findOneAndUpdate({ repo, name, head: expectedOldHead }, { $set: { head: newHead } })` atomically swaps the head pointer iff the branch still matches what the client fetched. Concurrent different-user pushes never clobber each other: the winner gets `200 OK`, the loser gets `409 NON_FAST_FORWARD` and releases its reserved push session.
- **Same-actor concurrent push (`409 PUSH_SESSION_EXPIRED`):** If the same user runs two simultaneous `push` commands on the same branch from two terminals, initiating the second `PushSession` supersedes the prior pending session (`status: "released"`), reclaiming its reserved bytes cleanly; when the stale terminal finalizes, it receives an explicit `409 PUSH_SESSION_EXPIRED` message (`"Push session was superseded by a newer push on this branch or expired; run push/init again"`).
- **Atomic storage quotas (`REPO_QUOTA_BYTES` `100 MiB`, `USER_QUOTA_BYTES` `500 MiB`):** Quota checks count both committed `sizeBytes` and active pending `PushSession.reservedBytes` via conditional MongoDB `$inc` guards, rolling back cleanly on overflow or finalize failures and exposing `storageQuotaBytes` on `/api/v1/me` (never on public user DTOs). Expired abandoned blobs are swept by `runOrphanBlobSweep` (`npm run sweep:orphans`) using a 24h grace window safely longer than the 10m presigned URL TTL.

---

## 6. Web Security, XSS Defense, CSP & Production Cookie/Proxy Topology

- **XSS-resistant code, diff & README rendering:** Repository file names, paths, code, and commit messages render exclusively through React elements (`prism-react-renderer` / plain-text React fallback — zero `dangerouslySetInnerHTML`). Markdown READMEs use `marked` + strict DOMPurify hooks that block remote/data images (`[Image blocked: ...]`, zero third-party requests), strip `javascript:`/`data:` links, and add `rel="noopener noreferrer"` on external links.
- **Strict SPA & API CSP:** API sends `helmet` (`default-src 'none'; frame-ancestors 'none'`) and strict allowlisted CORS (`CORS_ORIGINS` rejecting `*`). Frontend `vercel.json` serves `default-src 'self'`, `script-src 'self'`, self-hosted `@fontsource` fonts (`font-src 'self'`, max 3 WOFF2 files), `frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, and exact production `connect-src` (`https://api.<domain>`), verified in Chromium with zero CSP violations.
- **Same-site cookies & `TRUST_PROXY`:** Hosting web on `app.<domain>` and API on `api.<domain>` lets `COOKIE_DOMAIN=.<domain>` share the `rs_session` readability hint cleanly under `SameSite=Lax; Secure` while keeping `rsp_refresh` host-only to `api.<domain>`. Behind Render or AWS ALB (`TRUST_PROXY=1`, or `2` behind CloudFront + ALB), Express reads real client IPs from `X-Forwarded-For` instead of pooling every user into one shared rate-limit bucket (kept `false` in local dev).
