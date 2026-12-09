# 01 - Current State Audit

Snapshot of both repositories read on 8 Dec 2026. This is a **source review**; the deployed app was not run. Only the latest commit of each repo was inspected, so commit history was not reviewed.

## 1. Backend (VCS-Backend)

### 1.1 Layout

```
index.js                     # starts Express AND registers yargs CLI commands
routes/ main.router.js user.router.js repo.router.js issue.router.js
controllers/ userController.js repoController.js issueController.js
             init.js add.js commit.js push.js pull.js revert.js   # CLI
models/ userModel.js repoModel.js issueModel.js
middleware/ authMiddleware.js authoriseMiddleware.js              # BOTH EMPTY
config/aws-config.js         # hardcoded bucket "vcs7bucket", region ap-south-1, aws-sdk v2
.apnaGit/ hello.txt commit.json                                   # junk committed
```

Dependencies of note: express 5, mongoose 9, jsonwebtoken, bcryptjs, socket.io, yargs 18, uuid, `aws-sdk` v2 (end-of-life), `body-parse` (typo package), `http` (placeholder package), `mongodb` (redundant).

### 1.2 Current endpoints (all unauthenticated)

| Method | Path | Notes |
|--------|------|-------|
| POST | /signup, /login | Returns `{token, userId}`; token 1h, no refresh |
| GET | /allUsers | Public list of users |
| GET | /userProfile/:id | |
| PUT | /updateProfile/:id | Anyone can edit anyone |
| DELETE | /deleteProfile/:id | Anyone can delete anyone |
| POST | /repo/create | Owner ID taken from request body |
| GET | /repo/all | Populates full owner document (leaks password hash) |
| GET | /repo/:id, /repo/name/:name, /repo/user/:userID | Returns arrays; populates owner |
| PUT | /repo/update/:id, DELETE /repo/delete/:id, PATCH /repo/toggle/:id | No ownership check |
| POST | /issue/create | Reads repo id from `req.params.id`, which the route does not define |
| GET | /issue/all, /issue/:id | `getAllIssues` missing `await` and reads a nonexistent param |
| PUT/DELETE | /issue/update/:id, /issue/delete/:id | Delete is missing `await`; update response call is malformed |

### 1.3 Models

- **User:** username, email, password, repositories[], followedUsers[], starRepos[].
- **Repository:** name (globally unique), description, content[] (strings), visibility (boolean), owner, issues[].
- **Issue:** title, description, status (open/closed), repository. No author, assignee, number, labels or comments.

### 1.4 CLI behaviour

- `init` creates `.apnaGit/` with config.
- `add <file>` copies one file to staging (basename only).
- `commit <msg>` copies all staged files to `commits/<uuid>/` plus `commit.json`. No parent link, no hash. Staging is not cleared.
- `push` uploads every local commit file to S3 at `commits/<uuid>/<file>` (shared namespace, no auth, no repo scoping).
- `pull` downloads everything under `commits/` (all users, all repos); logs success inside the loop.
- `revert <id>` copies that commit's files over the working directory.
- The CLI is not connected to the web app: repository `content[]` is unrelated to S3 commits.

### 1.5 Realtime

Socket.IO `joinRoom(userID)` accepts any ID from any client. Nothing emits events.

## 2. Frontend (VCS-Frontend)

- Stack: React 19, Vite 7, react-router-dom 7, axios, @primer/react, @uiw/react-heat-map.
- Routes: `/` Dashboard, `/auth` Login, `/signup`, `/profile`, `/create`, `/repo/:id`, `/issues`.
- State: `AuthContext` holding only the user id; token and userId in `localStorage`.
- Route guarding: client-side check using `window.location.pathname`.
- API base URL: defined in `src/config.js` but hardcoded again in Profile, RepoDetails and CreateRepo.
- Only the Profile page sends the `Authorization` header.
- About 32 `console.log` / `alert` / `localStorage` usages.

## 3. Defects

### 3.1 Security (priority)

1. No route is protected; middleware files are empty.
2. IDOR on update/delete of users, repos, issues.
3. `/repo/all`, `/repo/:id`, `/repo/name/:name` populate `owner` with no field selection: bcrypt hash and email leak.
4. Private repos returned to everyone by `/repo/all`.
5. `/allUsers` public.
6. CORS `*` on Express and Socket.IO; Socket.IO rooms unauthenticated.
7. No validation, rate limiting, helmet or NoSQL sanitising.
8. Token in `localStorage`; 1h lifetime; no refresh or revocation.
9. CLI and S3 namespace unauthenticated and shared between all users.

### 3.2 Functional bugs

1. Issue creation fails (repository id never read from the request body the UI sends).
2. Issue list and delete are broken (missing `await`, wrong param).
3. Issue update responds incorrectly.
4. Repo details page reads `repoName`; API returns an array with `name`.
5. Issue page filters on fields that do not exist in the schema (assignee, createdBy, and variants).
6. `updateRepositoryById` can overwrite description with `undefined` and push `undefined` into content.
7. Repo name is globally unique rather than unique per owner.
8. CLI: staging not cleared, pull log inside loop, revert overwrites without checks.

### 3.3 Fake or inert UI

- Heatmap uses random data for January 2001.
- Followers/following hardcoded (10 / 3); Follow button does nothing.
- Both search inputs on the dashboard and the "New view" button do nothing.
- The web UI never shows commits or files.

### 3.4 Hygiene

- One entry file starts both server and CLI.
- No tests, CI, Docker, API docs, structured logging or env validation.
- Junk committed (`.apnaGit/`, `hello.txt`, `commit.json`).
- README mismatch about frontend hosting.

## 4. Keep, change, discard

| Keep | Change | Discard |
|------|--------|---------|
| Dark GitHub-style look, dashboard / issues / profile layout ideas | Auth, models, API shape, error handling | Random heatmap data, hardcoded counters |
| React + Vite + Router, axios | Move to TypeScript, TanStack Query, single API client | `alert()` error handling, `window.location` guards |
| Express 5, Mongoose, JWT, bcrypt concept | Add argon2id (or bcrypt cost 12), refresh rotation | `body-parse`, `http`, `mongodb`, `aws-sdk` v2 |
| yargs-based CLI idea, S3 as blob store | New CLI package, content-addressed protocol | Shared `commits/<uuid>` S3 layout |
