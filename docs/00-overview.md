# 00 - Project Overview

## 1. Vision

**RepoSphere** is a Git-like version control platform with a web UI and an installable CLI. Developers create repositories, commit and push snapshots from the command line, then browse files, commit history, diffs, branches and issues in the browser. Metadata lives in **MongoDB**; file contents live in **AWS S3** as content-addressed objects.

One-line pitch for a resume: *"A Git-like platform with a content-addressed S3 object store, an npm-published CLI, and a secure, tested, load-tested Node/React web app."*

## 2. Goals

| ID | Goal | How we know it is met |
|----|------|-----------------------|
| G1 | The version-control engine is real | CLI push and the web UI show the same commits, files and diffs; hashes are verified server-side |
| G2 | Secure by default | No unauthenticated write route; no sensitive field in any response; security tests pass in CI |
| G3 | Scalable by design and measured | Cursor pagination, indexes, caching, queue; k6 report with real numbers |
| G4 | Recruiter and HR ready | Landing page, demo account, README with architecture, demo video, CI badge |
| G5 | Explainable in an interview | Every major decision recorded in an ADR with trade-offs |

## 3. Non-goals

- Re-implementing the real Git wire protocol or pack files.
- Binary delta compression.
- CI runners, enterprise SSO, billing.
- Supporting repositories above the documented limits (see system design, section Limits).

## 4. Users

- **Developer (CLI user):** initialises, commits, pushes, clones, pulls.
- **Collaborator:** reads or writes to a repo they were invited to; comments on issues.
- **Reviewer / recruiter:** opens the live demo with a seeded account and explores quickly.

## 5. Feature scope

| Priority | Feature |
|----------|---------|
| P0 (must) | Register / login / refresh / logout; email verification; repos CRUD with public/private; CLI (login, init, add, status, commit, log, push, pull, clone, branch, checkout, diff); file browser; commit history; commit diff; issues with comments and labels; real contribution heatmap; stars; follow |
| P1 (should) | GitHub OAuth; personal access tokens; password reset; notifications (Socket.IO); repo search; collaborators and roles; pull requests with fast-forward merge |
| P2 (nice) | Three-way text merge; webhooks; CloudFront for downloads; Lambda post-push job; repository insights (language stats) |

## 6. Technology stack (target)

| Layer | Choice | Why |
|-------|--------|-----|
| Frontend | React 19, Vite, TypeScript, React Router 7, TanStack Query, Primer React or Tailwind | Keeps current stack; adds typing and caching |
| Backend | Node.js LTS, Express 5, TypeScript, Mongoose, zod | Keeps current stack; adds validation and types |
| Database | MongoDB Atlas | Document-shaped data (commits with trees, issues) |
| Object storage | AWS S3 (MinIO locally) | Content-addressed blobs; presigned URLs |
| Cache / queue | Redis, BullMQ | Caching, rate-limit store, background jobs |
| Realtime | Socket.IO (Redis adapter when scaled) | Notifications |
| Email | AWS SES (Mailpit locally) | Verification and reset mails |
| CI/CD | GitHub Actions, Docker | Repeatable builds |
| Testing | Vitest/Jest, Supertest, Testing Library, Playwright, k6 | Unit, API, UI, E2E, load |

## 7. Repositories

| Repo | Role | Current state |
|------|------|---------------|
| VCS-Backend | Express API plus (currently) the yargs CLI | Working basics, no route protection, several bugs (see audit) |
| VCS-Frontend | React + Vite SPA | Pages exist; several features are fake or inert |

Deployments referenced in the READMEs: backend on Render; frontend on AWS Amplify and/or Vercel (the READMEs disagree). **The MongoDB and AWS accounts are currently unavailable and credentials were lost.** Treat infrastructure as to be recreated (see architecture, section Environments).

## 8. Roadmap

| Week | Focus |
|------|-------|
| 0 | Recreate Atlas and AWS; docker-compose with Mongo, MinIO, Redis; Phase 0 hotfixes |
| 1 | Backend foundation, auth, security hardening |
| 2-3 | Version-control engine; CLI; file browser, commits, diff UI |
| 3-4 | Issues, social features, heatmap, notifications; scaling work; tests, CI, packaging |

Fallback two-week scope is defined in the implementation plan.

## 9. Glossary

- **Blob:** the bytes of one file, identified by its SHA-256 hash.
- **Tree:** the list of (path, blob hash) pairs describing a snapshot.
- **Commit:** a tree plus parent hash(es), author and message, identified by a hash.
- **Branch:** a named pointer to a commit.
- **Presigned URL:** a time-limited S3 URL that lets the CLI upload or download one object without AWS credentials.
- **Fast-forward:** moving a branch pointer to a commit that descends from the current head.
- **IDOR:** insecure direct object reference; acting on another user's object by guessing its ID.
