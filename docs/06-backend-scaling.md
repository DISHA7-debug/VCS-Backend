# 06 - Backend Scaling and Efficiency

Principle: **measure first, then optimize.** Build the efficient defaults (indexes, pagination, offloading bytes to S3), then prove them with load tests. Numbers in this document are targets to measure against, not claims.

## 1. Scaling ladder

| Stage | Setup | When |
|-------|-------|------|
| 0 | One API instance, Atlas M0, S3 | Demo, development |
| 1 | Redis for cache and rate limits; separate worker process | Phase 4 |
| 2 | 2+ API instances behind a load balancer; Socket.IO Redis adapter with sticky sessions | Traffic or availability need |
| 3 | Bigger Mongo tier with read replicas for heavy reads; CDN in front of downloads | Read-heavy growth |
| 4 | Shard `Commit` by `repo` if a single replica set is saturated | Only with evidence |

## 2. Make the API stateless

- No in-process sessions or caches that affect correctness. Auth state is in tokens and DB.
- Rate-limit counters, cache and queues live in Redis so any instance can serve any request.
- Uploads and downloads never stream through the API: S3 presigned URLs.
- Graceful shutdown: on SIGTERM stop accepting connections, finish in-flight requests, close Mongo and Redis, then exit.
- Health: `/healthz` (process up) and `/readyz` (Mongo and Redis reachable).

## 3. MongoDB efficiency

### 3.1 Indexes (create explicitly, verify with `explain()`)

| Collection | Index | Serves |
|------------|-------|--------|
| User | unique `username`, unique `email` | Login, profile lookup |
| Repository | unique `{owner, name}` | Repo page |
| Repository | `{owner, updatedAt:-1}` | A user's repo list |
| Repository | `{visibility, starCount:-1}` | Explore / popular |
| Repository | text `{name, description}` | Search |
| Commit | unique `{repo, hash}` | Commit page, idempotent insert |
| Commit | `{repo, createdAt:-1}` | History pagination |
| Branch | unique `{repo, name}` | Branch lookup, atomic update |
| Issue | unique `{repo, number}` | Issue page |
| Issue | `{repo, state, createdAt:-1}` | Issue lists |
| Comment | `{parent, createdAt:1}` | Thread display |
| Star, Follow | unique pair indexes | Toggle and existence checks |
| Notification | `{user, readAt, createdAt:-1}` | Inbox |
| ActivityDaily | unique `{user, date}` | Heatmap |
| RefreshToken | `tokenHash`, TTL on `expiresAt` | Refresh, cleanup |

Turn off `autoIndex` in production and apply indexes through a migration script.

### 3.2 Query practices
- Use `.lean()` for read paths and project only needed fields.
- Cursor pagination using `(createdAt, _id)` instead of `skip/limit` (offset pagination degrades with depth).
- Cap `limit` at 100; set `maxTimeMS` (for example 2 000 ms) on queries.
- Avoid unbounded `populate`; fetch related data in one batched query or denormalize small fields.
- Counters (`starCount`, `openIssueCount`, `commentCount`, follower counts) are maintained with `$inc` and periodically reconciled by a job, so list pages never run `count()`.

### 3.3 Aggregations
- Heatmap uses the precomputed `ActivityDaily` collection, not an aggregation over `Commit`.
- Any aggregation on the request path must have a supporting index and be benchmarked.

### 3.4 Connection management
- One shared Mongoose connection per process; tune `maxPoolSize` to the Atlas tier connection limits (free tiers have low limits, so keep instance count and pool small).
- Handle disconnect events; readiness reflects connection state.

### 3.5 Document size
- Commit tree cap of 5 000 entries keeps documents well under 16 MB.
- If larger trees are ever needed: store the tree manifest as a compressed JSON object in S3 and keep only `treeHash` plus a summary in Mongo.

## 4. Redis caching

| Cache key | TTL | Invalidated by |
|-----------|-----|----------------|
| `repo:{owner}/{name}:meta` | 60 s | repo update, star, push |
| `repo:{id}:branches` | 30 s | push, branch change |
| `commits:{repoId}:{branch}:{cursor}` | 60 s | push to branch |
| `explore:popular:{page}` | 5 min | time only |
| `activity:{userId}:{year}` | 5 min | time only |
| `diff:{repoId}:{blobA}:{blobB}` | 24 h | never (content-addressed, immutable) |

Rules:
- **Never cache authorization decisions or private-repo data in a shared key without including the viewer scope.** Cache public data broadly; cache private data per viewer or not at all.
- Prevent stampedes: short lock or "stale-while-revalidate" for hot keys.
- Cache is an optimization; every path must work if Redis is down.
- Add HTTP caching for immutable data: blobs and commits by hash can send `Cache-Control: public, max-age=31536000, immutable` when the repo is public, and `private` otherwise.

## 5. Background jobs (BullMQ)

| Queue | Jobs | Notes |
|-------|------|-------|
| `email` | verification, reset, "password changed" | Retry with backoff; idempotent by job id |
| `notifications` | fan-out on issue/comment/star/follow | Writes Notification docs, emits Socket.IO events |
| `maintenance` | orphan-blob sweep, deleted-repo S3 prefix cleanup (`repos/<repoId>/objects/`), counter reconciliation, expired token cleanup | Runnable now via `npm run sweep:orphans -- [--dry-run]`; moves to a BullMQ repeatable job in Phase 4 |
| `post-push` (stretch) | language stats, sample hash verification | Can become an AWS Lambda |

Run the worker as a separate process from the same codebase. Set concurrency per queue; add a dead-letter or failed-jobs view; expose queue depth as a metric.

- **Phase 4 BullMQ transition (`orphan-blob-sweep`):** `src/jobs/orphanSweep.ts` (`runOrphanBlobSweep`) is intentionally decoupled from CLI/stdio so Phase 4 can invoke it unchanged inside a BullMQ repeatable worker (`maintenanceQueue.upsertJobScheduler("orphan-blob-sweep", { every: 3600_000 })`), enforcing a grace period (`24h` default) strictly longer than `PRESIGNED_URL_TTL_SECONDS` (`10m`) and checking active `PushSession` references before deleting any S3 object.

## 6. Object storage efficiency

- Presigned URLs for all blob transfer; the API handles only metadata.
- Content addressing means unchanged files are never re-uploaded.
- Batch presign requests (max 200 hashes per call) and let the CLI upload in parallel (for example 8 concurrent PUTs).
- Files above a threshold (for example 16 MB) use multipart upload.
- Optional CloudFront in front of S3 for public-repo downloads; use signed URLs or origin access control so the bucket stays private.
- S3 lifecycle: abort incomplete multipart uploads after 1 day; sweep orphans after 24 hours (job above).

## 7. HTTP and Node efficiency

- `compression` for JSON responses; skip for already-compressed payloads.
- Keep-alive enabled; sensible server timeouts.
- Avoid blocking the event loop: no synchronous crypto or large `JSON.parse` on the request path; hash large files in streams on the CLI; run heavy diffs in a worker thread or job if inputs are large.
- **Compare diff backlog (Phase 4):** Cache `GET /repos/:owner/:name/compare/:range` line diffs in Redis keyed per immutable blob pair (`diff:{repoId}:{blobA}:{blobB}`, 24h TTL) and move heavy diff computation to a Node worker thread or BullMQ worker if latency thresholds are exceeded under load.
- Use ETags/conditional requests for repo and commit reads where useful.
- Frontend side: TanStack Query caching, route-level code splitting, virtualized long lists (commits, files), debounced search.

## 8. Realtime scaling

- Single instance: Socket.IO as is.
- Multiple instances: `@socket.io/redis-adapter` plus sticky sessions at the load balancer.
- Keep event payloads small (IDs and types); clients fetch details via REST.

## 9. Observability

- **Metrics** (prom-client or CloudWatch): request rate, error rate, latency histogram per route (RED), queue depth, Mongo pool usage, cache hit ratio.
- **Logs:** pino JSON with request id; sampled slow-query log.
- **Tracing (stretch):** OpenTelemetry.
- **Errors:** Sentry for API and frontend.
- **Alerts (documented even if not wired):** error rate above 2 percent, p95 latency above target, queue depth growing, Mongo connection saturation.

## 10. Load testing plan (k6)

Run against the Docker Compose stack or a staging deployment, never against production data.

| Scenario | Mix | Purpose |
|----------|-----|---------|
| Browse | 70 percent explore, repo page, commit list, file tree | Read path and caching |
| Auth | login and refresh at moderate rate | Hashing cost, rate-limit behaviour |
| Push | init + finalize with small trees (blobs mocked or MinIO) | Write path and 409 contention |
| Mixed | Browse + some pushes + issue creation | Realistic load |

Procedure:
1. Seed realistic data (for example 1 000 users, 5 000 repos, 100 000 commits).
2. Baseline run **before** caching and indexes tuned; record p50/p95/p99, throughput, error rate.
3. Apply indexes, pagination, caching; re-run; record the improvement.
4. Stress to find the breaking point; note the bottleneck (CPU, Mongo, connection pool).
5. Commit the k6 scripts and a `docs/perf/REPORT.md` with before/after tables and the machine spec.

Targets to try to meet on a small instance: p95 below 200 ms for cached reads and below 500 ms for uncached reads at 200 virtual users, error rate below 1 percent. Report whatever you actually achieve honestly; the before/after story is what matters.

## 11. Capacity and cost notes

- Free tiers have connection and storage limits; document them and the upgrade path.
- Rough storage: 5 million blobs at 20 KB average is about 100 GB; with per-repo dedupe the real figure is lower. Decide quotas per user for the public demo (for example 100 MB per repo).
- Add per-user and per-repo quotas to protect the demo bucket from abuse (`REPO_QUOTA_BYTES` defaults to 100 MB per repo; `USER_QUOTA_BYTES` defaults to 500 MB per user).

## 12. Scaling checklist

- [ ] All list endpoints cursor-paginated with capped limits
- [ ] Every query on a hot path verified with `explain()` as index-backed
- [ ] No `count()` on request path (counters instead)
- [ ] Redis cache with documented keys and invalidation; works with Redis down
- [ ] Blob bytes never pass through the API
- [ ] Worker process and queues running; retries and backoff configured
- [ ] Metrics, structured logs, Sentry in place
- [ ] k6 scripts and before/after report committed
- [ ] Graceful shutdown and health/readiness endpoints tested

### Backlog (Phase 4)
- **`authenticate` `tokenVersion` cache:** Currently `authenticate()` queries MongoDB (`UserModel.findById`) on every authenticated request to check `user.tokenVersion`. In Phase 4, add a short-TTL Redis cache (e.g., `auth:tokenver:{userId}`) with explicit invalidation on password change, `logout-all`, and password reset (falling back cleanly to MongoDB if Redis is unavailable).
