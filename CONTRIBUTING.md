# Contributing to RepoSphere Backend

Thank you for contributing!

## Prerequisites

- Node.js `26.x` (matching `.nvmrc`)
- Docker Desktop / Docker Engine (`docker compose up -d` for MongoDB, MinIO, Redis, Mailpit, and Azurite)

## Development Workflow

1. Fork and create a feature branch from `main` using Conventional Commits prefixes (`feat:`, `fix:`, `docs:`, `chore:`).
2. Copy environment template and start dependencies:
   ```bash
   cp .env.example .env
   docker compose up -d
   npm install
   ```
3. Run quality checks before opening a PR:
   ```bash
   npm run lint
   npm run format:check
   npm run typecheck
   npm run test:coverage
   npm run build
   ```
4. Never commit `.env` files, real tokens, emails, or credentials (`gitleaks` & Husky pre-commit checks guard commits).
5. Ensure new endpoints have zod validation schemas, `can()` authorization checks, OpenAPI documentation (`src/openapi/spec.ts`), and integration tests.
