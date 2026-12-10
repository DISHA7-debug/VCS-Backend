# 04 - Authentication and Authorization

## 1. Goals

- No unauthenticated write operation anywhere.
- Credentials and tokens are never exposed to JavaScript storage that XSS can read.
- Stolen refresh tokens are detectable and revocable.
- Authorization is decided server-side from the token, never from IDs sent by the client.

## 2. Credential types

| Credential | Used by | Lifetime | Storage on client | Storage on server |
|------------|---------|----------|-------------------|-------------------|
| Access token (JWT) | SPA API calls | 15 minutes | In memory only | Not stored |
| Refresh token (opaque, 256-bit random) | SPA silent refresh | 30 days, rotated on every use | httpOnly cookie | SHA-256 hash (with pepper) in `RefreshToken` |
| Personal access token (PAT) | CLI, scripts | Optional expiry, default 90 days | CLI config file, mode 0600 | Hash only; prefix `rsp_` stored for lookup |
| Email verify / password reset token | Email links | 24 h / 30 min, single use | URL | Hash only |

## 3. Passwords

- Hash with **argon2id** (preferred) or bcrypt with cost 12 or higher.
- Minimum length 10; reject very common passwords (zxcvbn score threshold or a small denylist). Optionally check the Have I Been Pwned range API using k-anonymity.
- Never return the hash: `passwordHash` has `select: false`; DTO mappers whitelist fields.
- Login is constant-time with respect to account existence: if the user does not exist, still run a dummy hash comparison. Return one generic message for wrong email or password.

## 4. Access token (JWT)

- Claims: `sub` (user id), `iat`, `exp`, `iss`, `aud`, `jti`, `ver` (token version for global revoke), and role.
- Sign with a strong secret (HS256) or an asymmetric key (EdDSA/RS256) if you want key rotation via `kid`.
- **Pin the algorithm** on verification; reject `none` and unexpected algorithms.
- Do not put email or other PII in the token.
- The SPA keeps the token in a JavaScript variable. On page load it calls `POST /auth/refresh` to obtain a fresh one.

## 5. Refresh token rotation with reuse detection

Each login creates a new **family** (`familyId`). Every refresh issues a new token in the same family and marks the old one `replacedBy`.

```
POST /auth/refresh
  read cookie
  find RefreshToken by hash
  not found / expired / revoked      -> 401, clear cookie
  already used (replacedBy is set)   -> REUSE DETECTED: revoke whole family, audit log, 401
  else                               -> rotate: create new token, mark old replaced, return new access token + set new cookie
```

`RefreshToken` fields: `user`, `familyId`, `tokenHash`, `expiresAt`, `revokedAt`, `replacedBy`, `userAgent`, `ip`, `createdAt`. TTL index on `expiresAt`.

Logout revokes the current family. Logout-all revokes every family for the user and increments the user's token version.

## 6. Cookie and CSRF strategy

Cookie flags for the refresh cookie: `HttpOnly; Secure; Path=/api/v1/auth; SameSite=Lax` (or `Strict`).

- **Recommended:** serve the SPA and API from the **same site** (`app.example.com` and `api.example.com`). Cookies then work with `SameSite=Lax/Strict`, and CSRF risk on the refresh endpoint is minimal.
- If you must host on different registrable domains (for example Vercel and Render default domains), the cookie needs `SameSite=None; Secure`, becomes cross-site, may be blocked by browsers that restrict third-party cookies, and needs extra CSRF protection (custom header requirement such as `X-Requested-With`, strict CORS allowlist with credentials, and ideally a double-submit token). Avoid this if possible; get a cheap custom domain.
- Only `POST /auth/refresh` and `/auth/logout` rely on the cookie; all other endpoints use the `Authorization: Bearer` header, which is not sent automatically by browsers and so is not CSRF-prone.
- State-changing requests must not be possible via GET.

## 7. Registration and verification

1. `POST /auth/register` validates input (zod), checks username/email uniqueness (case-insensitive), hashes the password, creates the user with `emailVerified=false`, sends a verification email via the queue.
2. Verification link contains a random token (hash stored). Verifying sets `emailVerified=true`.
3. Unverified users may log in but cannot create public repos or push (configurable). Resend endpoint is rate limited.
4. To avoid account enumeration on registration, responses for existing emails should be neutral where practical (for example "check your email").

## 8. Password reset

- `POST /auth/forgot-password` always returns 202, regardless of whether the email exists.
- A single-use token valid for 30 minutes is emailed; only the hash is stored.
- `POST /auth/reset-password` sets the new password, revokes **all** refresh token families, increments token version, and sends a "your password changed" email.

## 9. GitHub OAuth (P1)

- Authorization code flow with a random `state` bound to the browser session (and PKCE if supported).
- Redirect URI is fixed and allowlisted.
- Link by GitHub id first; link by email only if GitHub reports the email as verified.
- OAuth-only accounts have no password hash; allow setting one later.
- Do not log provider tokens; do not store them unless a feature needs them (it does not).

## 10. Personal access tokens (CLI)

- Format: `rsp_<8 char id>_<32+ random chars>`. Show once at creation. Store `prefix` (id part) and `tokenHash`.
- Scopes: `repo:read`, `repo:write`, `user:read`. Optional expiry, `lastUsedAt`, revoke from the UI.
- `reposphere login` prompts for a token (MVP). Stretch: **device authorization flow** (CLI shows a code, user approves in the browser).
- The CLI stores the token in a user-level config file with permission 0600 and never inside a repository directory.
- Server middleware accepts either a JWT or a PAT in `Authorization: Bearer`, tells them apart by the `rsp_` prefix, and applies scope checks for PATs.
- **Activity privacy rule:** Private-repo activity counts on `GET /api/v1/users/:username/activity` are visible only to the profile owner (0-count days are omitted for all non-owners), and a PAT never exposes private-repo counts without an explicit `repo:read` scope (for example, a `user:read`-only PAT only sees public counts).

## 11. Authorization model

Roles per repository: `owner`, `write` (collaborator), `read`. Public repos grant read to everyone, including anonymous.

| Action | Anonymous | Authenticated non-member | Read | Write | Owner |
|--------|-----------|--------------------------|------|-------|-------|
| View public repo | yes | yes | yes | yes | yes |
| View private repo | no (404) | no (404) | yes | yes | yes |
| Push / create branch | no | no | no | yes | yes |
| Open issue | no | public repos only | yes | yes | yes |
| Edit/close any issue | no | no | no | yes | yes |
| Edit own issue/comment | no | yes (own) | yes (own) | yes | yes |
| Change settings, collaborators | no | no | no | no | yes |
| Delete repo | no | no | no | no | yes |

Implementation:

- One function `can(user, action, repo)` in a policy module; routes use `authorize("repo:write")`. No inline role checks scattered in controllers.
- Load the repository by `owner/name`, then check access. **Return 404 for private repos the caller cannot see** to avoid revealing existence.
- Owner of a created resource is always `req.user.id`, never a body field.
- Whitelist updatable fields (no mass assignment): `pick(body, [...])` after zod parsing.
- Admin role reserved for operations such as user suspension; keep minimal.

## 12. Realtime authentication

- Socket.IO handshake must include the access token (`auth: { token }`). Verify in `io.use(...)`.
- On connect, join only `user:<sub>`. Ignore any client-sent room IDs.
- Origin check uses the same CORS allowlist. Disconnect clients whose token expires and let the client reconnect after refreshing.

## 13. Sessions UI and audit

- `GET /me/sessions` lists active refresh families (device, IP prefix, last used). Users can revoke any.
- `AuditLog` records: login success/failure, password change/reset, token creation/revocation, refresh reuse detection, repo deletion, collaborator changes. Fields: `actor`, `action`, `target`, `ip`, `userAgent`, `at`.

## 14. Endpoint summary

| Endpoint | Auth | Rate-limit tier |
|----------|------|-----------------|
| POST /auth/register | none | strict (IP) |
| POST /auth/login | none | strict (IP and account) |
| POST /auth/refresh | cookie | medium |
| POST /auth/logout, /auth/logout-all | cookie or bearer | medium |
| POST /auth/forgot-password | none | strict |
| POST /auth/reset-password, /auth/verify-email | token in body | strict |
| GET /me, PATCH /me | bearer | standard |
| /me/sessions, /me/tokens | bearer (JWT only, not PAT) | standard |

## 15. Auth test checklist

- Wrong password, unknown email: same status and message; timing roughly equal.
- Access token expires and `/auth/refresh` returns a new one.
- Reusing an old refresh token revokes the family and returns 401.
- Logout invalidates refresh; logout-all invalidates all.
- Password reset revokes all sessions; reset token is single use and expires.
- Every protected route returns 401 without a token and 403/404 for a different user's resource (IDOR tests for update/delete of repos, issues, profile).
- PAT with `repo:read` cannot push.
- JWT with `alg: none` or a wrong signature is rejected.
- Login is rate limited; lockout/backoff after repeated failures.
- No response ever contains `passwordHash`, token hashes or reset tokens.
