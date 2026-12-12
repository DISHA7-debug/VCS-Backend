# 03 - System Design

## 1. Requirements

### Functional

- Register, log in, manage profile, follow users.
- Create, edit, delete, star repositories; public and private visibility; collaborators with roles.
- CLI: authenticate, init, stage, commit, branch, checkout, diff, log, push, pull, clone.
- Browse files at any branch or commit; view commit history; view diff between commits.
- Issues with number, labels, assignees, comments; open/close.
- Contribution heatmap per user from real commits.
- Notifications for issues, comments, stars, follows.
- Search repositories and users.

### Non-functional (targets, to be measured)

| Area | Target |
|------|--------|
| Read latency | p95 < 200 ms for list/detail endpoints at 200 concurrent virtual users on a small instance |
| Push | API handles metadata in < 500 ms p95; blob bytes bypass the API |
| Availability | Stateless API; restart-safe; health and readiness endpoints |
| Integrity | Every blob and commit hash verified server-side |
| Security | See 04-auth.md and 05-security.md |
| Cost | Fits free tiers for a demo; autoscaling not required |

## 2. Capacity assumptions (demo to small production)

- 10 000 users, 50 000 repos, 1 000 000 commits, 5 000 000 blob objects.
- Average commit tree: 50 entries; hard cap 5 000 entries per commit.
- Average commit document: about 10 KB; Mongo's 16 MB document limit is never approached under the cap.
- Reads dominate writes roughly 20:1.

## 3. Data model (MongoDB)

All collections have `createdAt` and `updatedAt`. Types shown informally.

### User
`username` (unique, lowercase, `[a-z0-9-]{3,39}`), `email` (unique, lowercase), `emailVerified`, `passwordHash` (`select:false`, absent for OAuth-only), `avatarUrl`, `bio`, `oauth.github.id`, `counts{followers, following, repos}`, `role` (`user|admin`).

### Repository
`owner` (ref User), `name`, `description`, `visibility` (`public|private`), `defaultBranch`, `collaborators[{user, role}]`, `starCount`, `issueCounter`, `openIssueCount`, `sizeBytes`, `pushedAt`, `archived`.
Indexes: unique `{owner, name}`; `{owner, updatedAt:-1}`; text on `name, description`; `{visibility, starCount:-1}`.

### Commit
`repo`, `hash` (sha256 hex), `parents[]` (hashes), `treeHash`, `tree[{path, blob, size, mode}]`, `author{user, name, email}`, `message`, `committedAt` (client time).
Indexes: unique `{repo, hash}`; `{repo, createdAt:-1}`; `{repo, "author.user", createdAt:-1}`.

### Branch
`repo`, `name`, `head` (commit hash), `protected`.
Index: unique `{repo, name}`.

### Issue
`repo`, `number` (per repo, from `Repository.issueCounter` via atomic `$inc`), `title`, `body`, `state` (`open|closed`), `author`, `assignees[]`, `labels[]`, `commentCount`, `closedAt`.
Indexes: unique `{repo, number}`; `{repo, state, createdAt:-1}`; `{assignees, state}`; text on `title, body`.

### Comment
`parentType` (`issue|pr`), `parent`, `author`, `body`. Index `{parent, createdAt:1}`.

### PullRequest (P1)
`repo`, `number`, `title`, `body`, `base`, `head`, `state` (`open|merged|closed`), `mergeCommit`, `author`. Index unique `{repo, number}`.

### Star / Follow
`Star{user, repo}` unique pair. `Follow{follower, following}` unique pair. Counters on User/Repository are updated with `$inc` in the same service call.

### Notification
`user`, `type`, `payload`, `readAt`. Index `{user, readAt, createdAt:-1}`. Optional TTL of 90 days.

### ActivityDaily
`user`, `date` (`YYYY-MM-DD`, UTC), `count`. Unique `{user, date}`. Incremented on every accepted commit; drives the heatmap in O(365) reads.

### RefreshToken, PersonalAccessToken, AuditLog
Specified in 04-auth.md.

## 4. Object storage layout (S3)

```
s3://<bucket>/repos/<repoId>/objects/<sha256>      # immutable blob, key = content hash
```

- Per-repo prefix keeps authorization simple and isolates tenants. Dedupe happens within a repo.
- Bucket is private; Block Public Access on; server-side encryption on.
- Optional lifecycle rule for aborted multipart uploads.
- Orphaned blobs (uploaded but never referenced by a finalized commit) are removed by a scheduled job after 24 hours.

## 5. Hashing specification

All hashes are lowercase hex SHA-256.

- `blobHash = sha256(file bytes)`
- `treeHash = sha256(join("\n", sort_by_path(entries).map(e => `${e.mode} ${e.path} ${e.blob}`)))`
- `commitHash = sha256("tree " + treeHash + "\n" + parents.map(p => "parent " + p + "\n").join("") + "author " + name + " <" + email + "> " + unixSeconds + "\n\n" + message)`

Path rules: forward slashes, relative, no leading `/`, no `..`, no empty or `.` segments, no NUL, max 1024 bytes, reserved name `.reposphere` rejected. The server recomputes treeHash and commitHash and rejects mismatches.

## 6. API surface (`/api/v1`)

### Auth and account
`POST /auth/register`, `/auth/login`, `/auth/refresh`, `/auth/logout`, `/auth/logout-all`, `/auth/verify-email`, `/auth/forgot-password`, `/auth/reset-password`; `GET /auth/github`, `/auth/github/callback`; `GET|PATCH /me`; `GET /me/sessions`, `DELETE /me/sessions/:id`; `GET|POST /me/tokens`, `DELETE /me/tokens/:id`.

### Users
`GET /users/:username`, `/users/:username/repos`, `/users/:username/activity`; `POST|DELETE /users/:username/follow`; `GET /search?q=&type=repos|users`.

### Repositories
`GET /repos` (public, paginated, sortable), `POST /repos`, `GET|PATCH|DELETE /repos/:owner/:name`, `POST|DELETE /repos/:owner/:name/star`, collaborators `GET|PUT|DELETE /repos/:owner/:name/collaborators/:username`.

### Version control
- `GET /repos/:o/:n/branches`, `POST` create, `DELETE /branches/:name`
- `GET /repos/:o/:n/commits?branch=&cursor=&limit=`
- `GET /repos/:o/:n/commits/:hash`
- `GET /repos/:o/:n/compare/:base...:head`
- `GET /repos/:o/:n/tree/:ref/*path`
- `GET /repos/:o/:n/blob/:ref/*path` (UTF-8 text up to 1 MB inline in JSON `{ mode: "inline" }` or `Content-Type: text/plain; charset=utf-8` with `?raw=1`, always `X-Content-Type-Options: nosniff` and never `text/html`; binary, >1 MB, or `?download=1` returns a presigned attachment URL)
- `POST /repos/:o/:n/push/init`, `POST /repos/:o/:n/push/finalize`
- `GET /repos/:o/:n/pull/plan?branch=&have=`, `POST /repos/:o/:n/blobs/download-urls`

### Issues and PRs
`GET|POST /repos/:o/:n/issues`, `GET|PATCH /repos/:o/:n/issues/:number`, `GET|POST /repos/:o/:n/issues/:number/comments`; PR endpoints mirror issues plus `POST .../pulls/:number/merge`.

### Notifications, ops
`GET /notifications`, `POST /notifications/read`; `GET /healthz`, `GET /readyz`.

## 7. Key flows

### 7.1 Push (CLI to server)

```mermaid
sequenceDiagram
  participant CLI
  participant API
  participant S3
  participant DB
  CLI->>CLI: Build commits locally (hash blobs, tree, commit)
  CLI->>API: POST push/init {branch, expectedOldHead, commits[], blobHashes[]}
  API->>API: Authenticate (PAT), authorize write, validate paths and limits
  API->>DB: Check which commits/blobs already known
  API-->>CLI: {missingBlobs: [{hash, putUrl}]}
  CLI->>S3: PUT each missing blob (presigned)
  CLI->>API: POST push/finalize {branch, newHead, expectedOldHead}
  API->>S3: HEAD each referenced blob (exists, size matches)
  API->>API: Recompute tree and commit hashes
  API->>DB: Insert commits (idempotent upserts)
  API->>DB: Update branch only if head == expectedOldHead (atomic)
  API->>DB: Increment ActivityDaily, repo pushedAt
  API-->>CLI: 200 or 409 (non fast-forward)
  API->>API: Enqueue notifications job
```

Concurrency: the branch update is `findOneAndUpdate({repo, name, head: expectedOldHead}, {head: newHead})`. No match means another push won; return `409 NON_FAST_FORWARD` and the CLI asks the user to pull first. If the **same user** opens a newer `push/init` on the same repository and branch before an earlier pending push from another terminal finishes, the server releases the superseded pending session (preserving any quota-free retries only for blobs missing from the new push); finalizing the earlier `pushId` then returns `409 PUSH_SESSION_EXPIRED` (`"Push session was superseded by a newer push on this branch or expired; run push/init again"`). Commit inserts are idempotent (unique `{repo, hash}`), so retries are safe.

Verification note: presigned PUT URLs sign `ContentLength` and `ChecksumSHA256` (`x-amz-checksum-sha256` base64); tested live against MinIO (`403 SignatureDoesNotMatch` on mismatched length, `400 XAmzContentChecksumMismatch` on tampered bytes) and standard on AWS S3. Regardless, `push/finalize` always verifies existence and exact byte length via `HEAD` before committing metadata.

Quota accounting rules (enforced per repo via `REPO_QUOTA_BYTES` and per user via `USER_QUOTA_BYTES`):
1. **Reserve at `push/init`:** Sum declared sizes of blobs that are *not* already present in the repository (`missingBlobs` only—never count existing repo blobs twice) and verify/reserve against `REPO_QUOTA_BYTES` and `USER_QUOTA_BYTES`.
2. **Reconcile at `push/finalize`:** After `HEAD` verifies actual uploaded byte lengths in object storage, reconcile reserved bytes to verified bytes (`delta = verifiedTotal - reservedTotal`) so final `Repository.sizeBytes` and `User.counts.storageBytes` match exact stored sizes.
3. **Release on failure or expiry:** If a push fails validation, aborts, or its upload session expires before finalizing, release any unfinalized byte reservation cleanly.
4. **Reclaim on repo delete:** Deleting a repository subtracts `Repository.sizeBytes` from `User.counts.storageBytes` immediately and queues S3 object prefix removal under `repos/<repoId>/objects/`.

### 7.2 Pull and clone

1. `GET pull/plan?branch=main&have=<local head>` returns the commits after the common ancestor, in topological order, plus the list of blob hashes the client lacks.
2. `POST blobs/download-urls` with those hashes returns presigned GET URLs (batched, max 200 per call).
3. CLI downloads blobs, verifies each hash, writes objects, then moves the local branch and working tree.
4. Clone is pull with `have = null`.

### 7.3 Diff and compare

Tree diff: compare path to blob maps of two commits to classify added / removed / modified. Text diff for modified text files (up to 1 MB each) is computed on demand with a line-diff library and cached in Redis keyed by `(repoId, blobA, blobB)`. Binary files report "binary differs" only.

### 7.4 Merge (P1/P2)

- Fast-forward merge: allowed when `base.head` is an ancestor of `head`; update branch pointer.
- Three-way merge (stretch): find common ancestor, merge per file; conflicts reported, never auto-resolved.

### 7.5 Heatmap

On finalize, increment `ActivityDaily{user, date}` (`publicCount` or `privateCount`) on the **server UTC receive date** attributed strictly to the authenticated pusher (never client-supplied timestamps or author fields). `GET /users/:username/activity?from=&to=` (max 366 days) omits zero-count days and enforces strict privacy: **private-repo counts are visible only to the profile owner**, and a Personal Access Token never exposes private-repo counts without an explicit `repo:read` scope (e.g., `user:read`-only PATs never expose private counts). Cached 5 minutes per viewer visibility level in Phase 4.

### 7.6 Notifications

Domain events (issue opened, comment added, starred, followed) enqueue a job. The worker writes `Notification` documents and emits to Socket.IO room `user:<id>`. Sockets authenticate with the access token in the handshake; the server derives the room from the token.

## 8. Limits (enforced and documented)

| Item | Limit |
|------|-------|
| Max file size | 50 MB (configurable) |
| Files per commit | 5 000 |
| Commits per push | 500 |
| JSON body | 1 MB |
| Presigned URL expiry | 10 minutes |
| Page size | default 20, max 100 |
| Repo name | `[A-Za-z0-9._-]{1,100}` |
| Username | `[a-z0-9-]{3,39}`, excluding reserved route/system names (case-insensitive) |
| Branch name | `[A-Za-z0-9._-]{1,120}` (no `/`, `.`-prefix, `..`, or `.lock`; see [ADR 010](./adr/010-forbid-slash-in-branch-names.md)) |
| Inline blob preview | 1 MB text only |
| Issues body / comment | 64 KB |

## 9. Failure handling

| Failure | Behaviour |
|---------|-----------|
| Client uploads some blobs then dies | Re-run push; init returns only still-missing blobs; orphans purged after 24 h |
| Two pushes race | One gets 409; CLI instructs pull and retry |
| S3 unavailable | Push returns 503 with retry hint; metadata never points to unverified blobs |
| Redis down | API continues without cache; rate limiting falls back to in-memory limits with a warning log; queue-dependent features degrade |
| Mongo primary change | Driver retries; requests may fail transiently; clients retry idempotent calls |
| Worker crash | BullMQ retries with exponential backoff; jobs are idempotent |

## 10. Trade-offs to be ready to explain

- Per-repo S3 prefix gives isolation but no cross-repo dedupe.
- Embedding the tree in each commit makes reads fast but needs the size cap; very large trees would move to a separate Tree collection or an S3 manifest.
- Presigned URLs remove load from the API but need finalize-time verification.
- Branch updates use optimistic concurrency rather than locks.
