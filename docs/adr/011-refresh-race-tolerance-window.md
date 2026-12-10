# ADR 011: Bounded Refresh-Token Race Tolerance Window (`409 REFRESH_RACE`)

- **Status:** Accepted (2026-12-10)
- **Context:** Refresh tokens rotate on every `POST /api/v1/auth/refresh` call (`replacedBy` set atomically, old token rejected). Under strict single-use rejection, concurrent refresh calls carrying the same pre-rotation `rsp_refresh` cookie (for example: two open browser tabs waking up together, React StrictMode double-invoking startup session restore in development, or a dropped-connection client retry) cause the losing request to hit `REFRESH_REUSE_DETECTED` and revoke the user's entire active session family, unexpectedly logging them out across all tabs.

## Decision

Introduce a bounded, configurable grace window (`REFRESH_RACE_WINDOW_MS`, default `10000` ms / 10 seconds) for re-presented rotated refresh tokens in [`refreshSession`](../../src/modules/auth/auth.service.ts):

1. When a refresh token already has `replacedBy` set, look up its replacement record and check BOTH invariants:
   - The rotation happened within `REFRESH_RACE_WINDOW_MS` (`now - rotatedAt <= windowMs`), **AND**
   - The replacement token still exists, has **not** been revoked (`revokedAt === null`), and has **not itself been rotated/used** (`replacedBy === null`).
2. If both hold, return **`409 Conflict` (`error.code = "REFRESH_RACE"`)** without revoking the session family, and emit **no `Set-Cookie` header** (neither setting a new token nor clearing the browser's updated cookie). The frontend waits briefly and retries once so the browser sends the updated `rsp_refresh` cookie already stored by the winning tab/request.
3. If the replay arrives outside `REFRESH_RACE_WINDOW_MS`, or **after** the replacement token has already been used (`replacement.replacedBy !== null`), or when `REFRESH_RACE_WINDOW_MS=0`, revoke the entire `familyId`, write `auth.refresh.reuse_detected` to `AuditLog`, clear the cookie, and return `401 REFRESH_REUSE_DETECTED`.

## Security Trade-off & Why This Is Safe

- **No token minting on race:** Unlike naive grace-period caching that returns a second access token or re-issues the replacement cookie on a duplicate request (which would hand a live session to a cookie thief who replayed after the victim), `409 REFRESH_RACE` leaks **no credentials**. Only a browser tab sharing the browser's updated `HttpOnly` cookie jar succeeds when retrying.
- **Strictly bounded theft window:** An attacker who steals an already-rotated cookie only avoids immediate family revocation for at most 10 seconds *and* only until the legitimate client next uses or rotates the replacement token (`replacement.replacedBy !== null`). The moment the legitimate client or attacker attempts a second rotation on either branch, `REFRESH_REUSE_DETECTED` revokes the entire family.
- **Reversibility:** Setting `REFRESH_RACE_WINDOW_MS=0` in `.env` immediately restores strict zero-window revocation with zero code changes.
