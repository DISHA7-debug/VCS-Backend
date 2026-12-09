# 08 - Definition of Done

The project is considered **complete** when every item below is ticked, or explicitly deferred with a written reason in the README roadmap. Items are written to be verifiable.

## 1. Functional completeness

- [ ] A new user can register, verify email, log in, create a repo, and see it listed
- [ ] From the CLI: `login`, `init`, `add`, `status`, `commit`, `log`, `branch`, `checkout`, `diff`, `push`, `pull`, `clone` all work
- [ ] A scripted test proves: init, commit, push, clone into another directory, the two working trees are identical (byte for byte)
- [ ] The web UI shows the same files, commits and diffs the CLI pushed
- [ ] Branches can be created and switched in CLI and viewed in the UI
- [ ] Issues: create, comment, label, assign, close/reopen, per-repo numbering
- [ ] Stars and follows work and counters are correct
- [ ] Contribution heatmap is computed from real commits (no random or hardcoded data)
- [ ] Notifications arrive in real time for the documented events
- [ ] Search returns repos and users
- [ ] No inert buttons, dead links or placeholder numbers remain in the UI

## 2. Authentication and authorization (doc 04)

- [ ] Every non-public endpoint requires a valid token
- [ ] Access token 15 min, in memory only; refresh in httpOnly Secure cookie with rotation
- [ ] Refresh reuse detection revokes the family (tested)
- [ ] Logout and logout-all work; password reset revokes all sessions
- [ ] Email verification and password reset flows work
- [ ] Personal access tokens with scopes; revocation works
- [ ] IDOR test matrix passes for every mutating endpoint
- [ ] Private repos return 404 to non-members
- [ ] No `localStorage`/`sessionStorage` use for credentials (grep check in CI or review)

## 3. Security (doc 05)

- [ ] No response contains `passwordHash`, token hashes, reset tokens, or other users' emails
- [ ] helmet, strict CORS allowlist, HSTS in production, CSP on the SPA
- [ ] zod validation on every route; unknown keys rejected
- [ ] Rate limits on auth and write routes, backed by Redis
- [ ] Path traversal tests pass (server and CLI)
- [ ] Repository content is never rendered as HTML; Markdown sanitized
- [ ] S3 bucket private with Block Public Access; least-privilege IAM policy documented and applied
- [ ] Presigned URLs expire in 10 minutes or less and are issued only after authorization
- [ ] Secrets only in environment; gitleaks clean on full history; `.env.example` present
- [ ] `npm audit` has no unresolved high or critical findings in production dependencies
- [ ] `SECURITY.md` present

## 4. Architecture and code quality (docs 02, 03)

- [ ] Layered structure followed; controllers contain no business logic
- [ ] TypeScript strict mode on backend, frontend and CLI
- [ ] ESLint and Prettier clean; pre-commit hooks active
- [ ] One API client on the frontend; API URL defined in one place
- [ ] No `console.log` in production code paths; structured logging used
- [ ] Consistent error envelope with request ids
- [ ] ADRs written for the decisions listed in doc 02
- [ ] Unused and wrong dependencies removed (`body-parse`, `http`, `mongodb`, `aws-sdk` v2)

## 5. Scalability and performance (doc 06)

- [ ] All list endpoints use capped cursor pagination
- [ ] Indexes created through migration; `explain()` evidence saved for hot queries
- [ ] No `count()` on request paths
- [ ] Redis cache in place and the app works with Redis stopped
- [ ] Worker process with BullMQ handling email, notifications and maintenance
- [ ] Blob bytes never pass through the API
- [ ] `/healthz`, `/readyz`, graceful shutdown tested
- [ ] k6 scripts and `docs/perf/REPORT.md` with before and after numbers and machine spec

## 6. Testing and CI

- [ ] Backend coverage at or above 70 percent for services; auth paths fully covered
- [ ] Frontend component tests for key flows
- [ ] At least one Playwright E2E (register, create repo, see pushed commit)
- [ ] GitHub Actions runs lint, typecheck, tests, build, audit and secret scan on every PR
- [ ] CI badge shown in the README and main branch is green

## 7. UI and UX

- [ ] Landing page, login/register, dashboard, repo page (Code, Commits, Issues, PRs), profile, settings, 404
- [ ] Skeleton loaders, empty states, toasts, form validation messages
- [ ] Light and dark theme
- [ ] Responsive from 375 px up; keyboard navigable; labels and contrast checked
- [ ] Lighthouse scores recorded (target 90+ for performance, accessibility, best practices)
- [ ] Command palette and working search
- [ ] "Try demo account" shows a populated, realistic dataset

## 7b. Operations

- [ ] One-command local environment: `docker compose up`
- [ ] Production deployment live on a custom domain with same-site cookies working
- [ ] Sentry receiving errors from API and web
- [ ] Backups or a documented data export for the demo database
- [ ] Billing alert set on the AWS account; MFA enabled on root and admin users

## 8. Documentation and recruiter readiness

- [ ] README: one-line pitch, live link, demo GIF, architecture and ER diagrams, tech-choice table, security section, performance results, roadmap, local setup in under 5 commands
- [ ] 2-3 minute demo video linked
- [ ] Both repos have clear descriptions, topics and pinned status on GitHub
- [ ] Commit history is clean and meaningful (Conventional Commits, no junk files)
- [ ] `docs/interview-notes.md` covers: how Git stores objects, why content hashing dedupes, JWT vs sessions and token storage, push flow and its scaling, large-file handling, why MongoDB here and where SQL would fit, what changes at 100 000 users
- [ ] Resume bullets drafted using **measured** numbers only

## 9. Release gate

Before announcing the project (resume, LinkedIn, applications):

1. Fresh clone on a clean machine: follow the README; the app runs.
2. Run the full CI pipeline locally and remotely: green.
3. Run the security checklist (doc 05, section 6) and record the result.
4. Run the k6 suite once more and confirm the report matches the README.
5. Click through the live demo with the demo account on desktop and a phone-sized viewport.
6. Confirm no secrets in the repos or history.
