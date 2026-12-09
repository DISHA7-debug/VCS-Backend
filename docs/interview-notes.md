# RepoSphere — Interview Talking Points

Plain-language notes covering key architecture and security choices in Phase 1 & Phase 2A.

---

## 1. How Blobs, Trees, and Commits Are Hashed (`@reposphere/core`)

- **Content-addressed storage (just like Git):** Every file, directory snapshot, and commit gets a SHA-256 fingerprint derived purely from its bytes/metadata.
- **Blob hash:** `sha256(raw file bytes)`. If two commits contain the exact same file, its hash is identical, so we store it once per repository.
- **Tree hash:** We validate every path (relative, forward slashes only, no `..`, no NUL/control characters, max 1024 bytes, `.reposphere` forbidden), allow only file modes `100644` (regular file) or `100755` (executable), sort entries by **raw UTF-8 byte order** (so Windows, macOS, and Linux never sort strings differently by locale), join `"<mode> <path> <blobHash>"` with `\n`, and hash that string.
- **Commit hash:** `sha256("tree <treeHash>\nparent <parentHash>\nauthor <name> <<email>> <unixSeconds>\n\n<message>")`.
  - Author names and emails reject `\n`, `\r`, `\0`, `<`, and `>`, and enforce strict length caps so nobody can smuggle fake `parent` lines or extra `\n\n` boundaries into the header.
  - Both CLI and server import the exact same `@reposphere/core` workspace library, and the server **always recomputes** tree and commit hashes instead of trusting the client.

---

## 2. Why Branch Updates Use Compare-and-Swap (`expectedOldHead`)

- Suppose Alice and Bob both clone when `main` points to commit `A`. Alice pushes `B` and Bob simultaneously pushes `C`.
- If the server simply did "read `branch.head`, then write `newHead`", whoever finished second would silently overwrite the first person's commit (**lost update**).
- Instead, we store a unique `{ repo, name }` index on `Branch` and update atomically in MongoDB:
  `findOneAndUpdate({ repo, name, head: expectedOldHead }, { $set: { head: newHead } })`.
- MongoDB checks `head === expectedOldHead` and sets `head = newHead` in one indivisible operation—no distributed lock needed. The winner gets `200 OK`; the loser matches zero documents and gets `409 NON_FAST_FORWARD`, telling their CLI to pull and merge/rebase first.

---

## 3. Why Refresh Tokens Rotate (and Have Families)

- Access tokens are short-lived JWTs (`15m`) kept **only in React memory** so XSS cannot grab them from `localStorage`.
- To keep users signed in across page reloads, a long-lived opaque refresh token lives in an `HttpOnly; SameSite=Lax; Path=/api/v1/auth` cookie.
- Every `/api/v1/auth/refresh` call **rotates** the cookie: it marks the old token `replacedBy = newHash`, issues a brand-new token under the same `familyId`, and stores only its HMAC-SHA256 hash.
- **Reuse detection:** Because we claim the old token atomically (`replacedBy: null, revokedAt: null`), if a stolen old token is ever replayed after rotation, the server immediately revokes **every token in that `familyId`**, writes an `AuditLog` event, and kicks out both the thief and the hijacked session with `401 REFRESH_REUSE_DETECTED`.
- `logout-all` and password reset also increment `User.tokenVersion` so existing `15m` JWTs stop working immediately instead of staying valid until expiry.

---

## 4. Why Personal Access Tokens (`rsp_`) Are Stored Hashed (and Kept Off `/me/tokens`)

- CLI users need long-lived credentials without keeping a browser cookie jar. Our PAT format is `rsp_<8-char prefix>_<48-char random hex>`.
- We show the full token **once** at creation and save only the 8-char prefix (for UI display) plus its HMAC-SHA256 `tokenHash`. Even if the database is leaked, attackers cannot reconstruct raw `rsp_...` tokens.
- Every PAT carries narrow scopes (`repo:read`, `repo:write`, `user:read`), so a read-only CI token cannot push or delete repos.
- Management endpoints (`/api/v1/me/tokens` and `/api/v1/me/sessions`) require **`JWT_REQUIRED` (`authType === "jwt"`)**: a leaked CLI token cannot mint more tokens, expand its own scopes, or revoke browser sessions.
