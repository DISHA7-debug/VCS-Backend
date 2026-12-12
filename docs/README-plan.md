# RepoSphere — Recruiter-Facing README Plan (Planning Only)

> **Purpose:** Blueprint for rewriting [`VCS-Backend/README.md`](../README.md) and `VCS-Frontend/README.md` once cloud deployment and k6 load measurements are complete. Do not replace live demo placeholders or k6 metrics with guessed numbers.

---

## 1. Unified Positioning & Header Slot (`Both Repos`)

- **One-line pitch:**  
  *Content-addressed Git-like version control platform (API, CLI, and React web client) with SHA-256 object hashing, direct-to-S3 presigned transfers, CAS branch updates, and rotating cookie sessions.*
- **Live link placeholders (fill after cutover):**
  - **Web App:** `https://app.<domain>` *(placeholder — Vercel)*
  - **API Health:** `https://api.<domain>/healthz` *(placeholder — Render / AWS ECS)*
  - **Companion Repo:** cross-link [`DISHA7-debug/VCS-Backend`](https://github.com/DISHA7-debug/VCS-Backend) <-> [`DISHA7-debug/VCS-Frontend`](https://github.com/DISHA7-debug/VCS-Frontend)
- **Visual Media Slots (record after final UI & prod deploy):**
  - **Hero Demo GIF (`<= 5 MB`, 1280px dark mode):** `![RepoSphere CLI push and commit diff walkthrough](./docs/media/reposphere-push-demo.gif)` *(shows `reposphere init/add/commit/push` -> live commit diff + code explorer)*
  - **Walkthrough Video Slot (`60–90s` narrated loom/MP4 link):** `[Watch the 90-second architecture & workflow demo](https://<video-url-placeholder>)`

---

## 2. Shared Diagrams (`Mermaid`)

### 2.1 System Architecture Diagram (`flowchart LR`)

```mermaid
flowchart LR
  CLI["RepoSphere CLI (@disha7-debug/reposphere)"]
  SPA["React + Vite SPA (Vercel)"]
  API["Node.js + Express API"]
  CORE["@reposphere/core (SHA-256 Hashing & Validation)"]
  MONGO["MongoDB Atlas (Metadata, Refs, Commits, Quotas)"]
  S3["AWS S3 Private Bucket (Blobs by SHA-256)"]
  REDIS["Managed Redis (Phase 4 Cache, Rate Limits, BullMQ)"]
  SES["AWS SES / Mailpit (Verification & Reset Email)"]

  SPA -->|"REST /api/v1 + HttpOnly Cookie + Memory JWT"| API
  CLI -->|"PAT Bearer Auth + Push/Pull Plan"| API
  CLI -->|"Direct Presigned PUT/GET (0 API byte proxying)"| S3
  SPA -->|"Presigned Download Links (noopener)"| S3
  CLI -.-> CORE
  API -.-> CORE
  API --> MONGO
  API --> REDIS
  API --> SES
```

### 2.2 Entity-Relationship Diagram (`erDiagram`)

```mermaid
erDiagram
  User ||--o{ Repository : owns
  User ||--o{ RefreshToken : holds
  User ||--o{ PersonalAccessToken : mints
  User ||--o{ ActionToken : verifies
  User ||--o{ ActivityDaily : aggregates
  Repository ||--o{ Branch : has
  Repository ||--o{ Commit : stores
  Repository ||--o{ RepoBlob : tracks
  Repository ||--o{ PushSession : stages
  Repository ||--o{ Issue : opens

  User {
    ObjectId _id
    string username
    string email
    boolean emailVerified
    int tokenVersion
    string role
    object counts
  }
  Repository {
    ObjectId _id
    ObjectId owner
    string nameLower
    string visibility
    string defaultBranch
    int openIssueCount
    int sizeBytes
  }
  Branch {
    ObjectId _id
    ObjectId repo
    string name
    string head
    boolean protected
  }
  Commit {
    ObjectId _id
    ObjectId repo
    string hash
    array parents
    string treeHash
    array tree
  }
  RepoBlob {
    ObjectId _id
    ObjectId repo
    string hash
    int sizeBytes
  }
  PushSession {
    ObjectId _id
    ObjectId repo
    ObjectId actor
    string branch
    string expectedOldHead
    string newHead
    int reservedBytes
    string status
  }
```

---

## 3. Tech-Choice Table with Trade-offs

| Layer | Choice | Trade-off / Why Chosen |
|---|---|---|
| **Shared VCS Core** | `@reposphere/core` (TypeScript, deterministic SHA-256 + raw UTF-8 sort) | Avoids locale differences across OSes and guarantees CLI and server compute identical hashes; trades Git binary packfile compatibility for simple JSON/blob debuggability. |
| **Object Storage** | Direct-to-S3 presigned URLs (`@aws-sdk/client-s3`) | Keeps Node API heap & bandwidth free of binary payloads; adds a 2-phase commit/cleanup lifecycle (`PushSession` + `runOrphanSweep`) vs single-request streaming uploads. |
| **Primary DB** | MongoDB + Mongoose (`strictQuery`, `autoIndex: false` in prod) | Flexible embedded `tree` documents (`<= 5,000` entries) give single-read commit inspection without joins, plus atomic `findOneAndUpdate` for CAS branches and quotas. |
| **Auth Tokens** | In-memory `15m` JWT + rotating `HttpOnly` refresh cookie + scoped `rsp_` PATs | Prevents `localStorage` XSS token theft while supporting non-browser CLI access; requires `COOKIE_DOMAIN` same-site subdomains (`app.` / `api.`) and refresh race handling. |
| **Frontend Stack** | React 19 + TypeScript + Vite + TanStack Query + `prism-react-renderer` | Route & component `React.lazy` chunks keep mobile initial JS compact (`109.8 kB` gzip entry); JSX-only code highlighting and DOMPurify README sanitization eliminate `dangerouslySetInnerHTML`. |
| **CI & E2E** | GitHub Actions (`gitleaks`, `vitest`, MinIO S3 tests, Playwright + Mailpit full-flow E2E) | Tests real auth, email verification, PAT creation, CLI push, and browser inspection together; backend checkout in frontend CI is SHA-pinned so cross-repo drift never silently breaks PRs. |

---

## 4. Security & Performance Sections

### 4.1 Security Summary (Per-Repo Readme Block)
- **Session & Token Hygiene:** Zero persistent browser tokens (`localStorage` / `sessionStorage` empty); rotating refresh cookies with reuse-triggered family revocation; `tokenVersion` immediate invalidation on reset/logout-all; HMAC-SHA256 hashed PATs (`repo:read`, `repo:write`, `user:read`) blocked from token/session management endpoints.
- **Injection & CSP:** Strict Zod validation, Express `mongoSanitize`, JSX-only React code/diff rendering, sanitized Markdown READMEs blocking remote `<img>` trackers and `javascript:`/`data:` URLs, `frame-ancestors 'none'`, and strict SPA CSP (`form-action 'self'`, exact API `connect-src`).
- **Private Resource Non-Disclosure & Transport:** Private repositories return `404` identically across UI, API, blobs, commits, and issues; CLI refuses non-HTTPS remotes outside `localhost`.

### 4.2 Performance & Benchmark Slot *(Reserved for Measured Results — Do Not Estimate)*
- **Frontend Lighthouse (`dist/` + CSP server, 3-run mobile median):** Populate from verified pre-merge / live-URL runs (Repo page `90`, Commit diff `94` performance; `100` accessibility, best practices, SEO; entry chunk `109.83 kB` gzip).
- **Backend k6 Load Benchmarks (`docs/perf/REPORT.md` — pending execution):**
  ```markdown
  | Endpoint Scenario | VUs | Before (p95 / RPS / 5xx) | After Index + Cache (p95 / RPS / 5xx) |
  |---|---|---|---|
  | `GET /repos/:owner/:name/commits` | TBD | TBD | TBD |
  | `GET /repos/explore` | TBD | TBD | TBD |
  | `POST /repos/:owner/:name/push/init` | TBD | TBD | TBD |
  ```

---

## 5. Run Locally in Under 5 Commands

```bash
# 1. Start MongoDB, MinIO (S3 + bucket init), Redis, and Mailpit
cd VCS-Backend && docker compose up -d
# 2. Configure env, install, build shared core/CLI, and run backend API
cp .env.example .env && npm install && npm run build && npm run dev
# 3. (Optional) Seed public demo repos cleanly in another terminal
npm run seed:demo
# 4. Run frontend web client (in VCS-Frontend)
cd ../VCS-Frontend && cp .env.example .env && npm install && npm run dev
```

*(Note: verify `.env` sets 32+ char `JWT_ACCESS_SECRET` and `REFRESH_TOKEN_PEPPER` before starting the API.)*

---

## 6. Project Structure, Roadmap & Licence

### 6.1 Dual-Repo Structure Outline
- **`VCS-Backend`:** `packages/core` (shared hashing/path/validation), `cli/` (`@disha7-debug/reposphere` esbuild single-file CLI), `src/modules/` (`auth`, `users`, `repos`, `vcs`, `issues`, `tokens`, `storage`, `audit`), `src/jobs/` (`orphanSweep`, `seedDemo`), `docs/` (`00..08`, `deploy-gates.md`, `deployment-plan.md`).
- **`VCS-Frontend`:** `src/pages/` (lazy-loaded Landing, Explore, Dashboard, RepoDetails, Issues, Profile, Settings, Auth), `src/components/repo/` (`CodeViewer`, `HighlightedCodeTable`, `DiffViewer`, `MarkdownReadme`, `FileTreeSidebar`), `src/lib/` (`apiClient`, `sessionHint`, `authBroadcast`, `queryKeys`), `scripts/` (`check-prod-bundle.mjs`, `playwright-ci.mjs`, `playwright-full-e2e.mjs`).

### 6.2 Roadmap & Licence
- **Completed:** Phase 0–1 (Security/Auth/PATs/API v1), Phase 2A–2D (Shared Core/Transfers/Quotas/CLI/Orphan Sweep/Read APIs), Frontend Redesign (3A–3D + PR #15 performance split), Full-Flow CI E2E (`#16`), Deployment Plan (`#48`–`#49`).
- **Next:** Cloud deployment cutover & k6 benchmark verification -> **Phase 3** (Stars, Follows, Text Search, BullMQ + Socket.IO Notifications, Pull Requests with Fast-Forward Merge) -> **3E** (Command Palette & Empty-State SVGs).
- **Licence:** MIT License (matching `LICENSE` in both repositories).
