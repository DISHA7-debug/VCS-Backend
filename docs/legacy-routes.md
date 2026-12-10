# Legacy Routes Inventory & Removal History

> **STATUS: REMOVED (returns `404 NOT_FOUND`).**
>
> All temporary Phase 0 compatibility routes listed below were removed once `VCS-Frontend` completed its full migration to `/api/v1` and cookie/in-memory auth (merged in `VCS-Frontend` PRs `#4`, `#5`, and `#6`) and end-to-end network logs confirmed zero legacy requests.

All active endpoints live exclusively under `/api/v1`.

## Auth & Users (`routes/user.router.ts` -> `controllers/userController.ts`)

| Legacy Method & Path | Successor (`/api/v1`) | Wrapper Notes | Removal Phase |
|----------------------|-----------------------|---------------|---------------|
| `POST /signup` | `POST /api/v1/auth/register` | Delegates to `registerUser`; echoes token field expected by legacy frontend | Phase 5 (5.1 / 5.2) |
| `POST /login` | `POST /api/v1/auth/login` | Delegates to `loginUser`; echoes token field expected by legacy frontend | Phase 5 (5.1 / 5.2) |
| `GET /userProfile/:id` | `GET /api/v1/users/:username` | Public safe projection (`toSafeUserDto`; never leaks `email` or `passwordHash`) | Phase 5 |
| `PUT /updateProfile/:id` | `PATCH /api/v1/me` | Self-only ownership check (`req.user.id === params.id`), argon2id password hashing | Phase 5 |
| `DELETE /deleteProfile/:id` | _(account deletion endpoint TBD)_ | Self-only ownership check (`req.user.id === params.id`) | Phase 5 |

## Repositories (`routes/repo.router.ts` -> `controllers/repoController.ts`)

| Legacy Method & Path | Successor (`/api/v1`) | Wrapper Notes | Removal Phase |
|----------------------|-----------------------|---------------|---------------|
| `POST /repo/create` | `POST /api/v1/repos` | Server-derived `owner = req.user.id`, delegates to `createRepository` | Phase 5 |
| `GET /repo/all` | `GET /api/v1/repos` | Capped limit, excludes private repos unreadable by caller | Phase 5 |
| `GET /repo/:id` | `GET /api/v1/repos/:owner/:name` | Checks `can(req.user, "repo:view", repo)` (404 on hidden private repos) | Phase 5 |
| `GET /repo/name/:name` | `GET /api/v1/repos/:owner/:name` | Filters visible repos with `can(req.user, "repo:view", repo)` | Phase 5 |
| `GET /repo/user/:userID` | `GET /api/v1/users/:username/repos` | Filters visible repos with `can(req.user, "repo:view", repo)` | Phase 5 |
| `PUT /repo/update/:id` | `PATCH /api/v1/repos/:owner/:name` | Checks `assertRepoPermission(req.user, "repo:settings", repo)`, delegates to `updateRepositorySettings` | Phase 5 |
| `PATCH /repo/toggle/:id` | `PATCH /api/v1/repos/:owner/:name` | Checks `repo:settings`, toggles `visibility` via `updateRepositorySettings` | Phase 5 |
| `DELETE /repo/delete/:id` | `DELETE /api/v1/repos/:owner/:name` | Checks `repo:delete`, delegates to `deleteRepositoryByDoc` | Phase 5 |

## Issues (`routes/issue.router.ts` -> `controllers/issueController.ts`)

| Legacy Method & Path | Successor (`/api/v1`) | Wrapper Notes | Removal Phase |
|----------------------|-----------------------|---------------|---------------|
| `POST /issue/create` | `POST /api/v1/repos/:owner/:name/issues` | Checks `issue:create`, delegates to `createIssueForRepo` (atomic `number`) | Phase 5 |
| `PUT /issue/update/:id` | `PATCH /api/v1/repos/:owner/:name/issues/:number` | Checks `issue:edit_own`, delegates to `updateIssueByDoc` | Phase 5 |
| `DELETE /issue/delete/:id` | `DELETE /api/v1/repos/:owner/:name/issues/:number` | Checks `issue:edit_own`, delegates to `deleteIssueByDoc` | Phase 5 |
| `GET /issue/all` | `GET /api/v1/repos/:owner/:name/issues` | Filters issues by `can(req.user, "repo:view", repo)` | Phase 5 |
| `GET /issue/:id` | `GET /api/v1/repos/:owner/:name/issues/:number` | Checks `repo:view` (404 for private non-members) | Phase 5 |
