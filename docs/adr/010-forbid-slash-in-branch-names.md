# ADR 010: Forbid Slashes (`/`) in Branch Names Across Core, API, and CLI

- **Status:** Accepted (2026-12-10)
- **Context:** Repository read routes in `VCS-Backend` (`GET /api/v1/repos/:owner/:name/tree/:ref`, `GET /api/v1/repos/:owner/:name/tree/:ref/*path`, `GET /api/v1/repos/:owner/:name/blob/:ref/*path`, `GET /api/v1/repos/:owner/:name/compare/:range`) and top-level UI URLs in `VCS-Frontend` (`/:owner/:name/tree/:ref/*path`, `/:owner/:name/blob/:ref/*path`) embed `:ref` as a single path parameter ahead of arbitrary nested file paths (`*path`).

## Problem

When `validateBranchName` previously permitted `/`, a branch named `feat/auth` made routes like:

```
GET /api/v1/repos/alice/app/tree/feat/auth/src/index.ts
```

ambiguous: Express parses `:ref = "feat"` and `*path = ["auth", "src", "index.ts"]`, looking up branch `"feat"` instead of `"feat/auth"` and returning `404`. Relying on percent-encoding (`feat%2Fauth`) is fragile because CDNs, reverse proxies, and routers frequently normalize or block `%2F` in URL path segments.

## Decision

Forbid `/` in branch names uniformly via `validateBranchNameCore` (`BRANCH_NAME_REGEX = /^[A-Za-z0-9._-]{1,120}$/`) in `@reposphere/core`, enforced on:
1. `@reposphere/core` (`validateBranchNameCore`)
2. Backend branch creation, lookup, and push (`src/modules/vcs/branch.service.ts`)
3. Local CLI branch/init/checkout/clone/push/pull (`cli/src/repo-store.ts`)

Users should separate words with hyphens (`feat-auth`, `release-1.0`) or dots/underscores instead of slashes.

## Alternatives Considered

1. **Move `ref` into a query parameter (`GET /tree/*path?ref=feat/auth`):** Would break clean, copy-pasteable GitHub-style URLs (`/:owner/:name/tree/:ref/*path`) on both the API and frontend router, and require rewriting all nested path wildcard routes and client links.
2. **Double-encode `%2F` in path segments:** Fragile across Vite dev server, Vercel/Nginx/CloudFront path normalization, and Express middleware decoding.

## Trade-offs & Reversibility

- **Trade-off:** Standard Git workflows allow slash-prefixed branches (`feat/x`), which RepoSphere rejects with `400 INVALID_BRANCH_NAME` and a clear error message.
- **Reversibility:** All validation flows through `validateBranchNameCore` in `@reposphere/core`. If hierarchical branch names are required later, switching to query-param refs (`?ref=`) and relaxing `BRANCH_NAME_REGEX` can be done in one coordinated API/UI change.
