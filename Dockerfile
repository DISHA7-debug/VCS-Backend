# syntax=docker/dockerfile:1

# Pin Node.js 26.14.0 (matches .nvmrc) by multi-arch manifest digest
FROM node:26.14.0-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS base
WORKDIR /app

# Stage 1: Install production dependencies only (workspace-aware)
FROM base AS prod-deps
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/package.json
COPY cli/package.json cli/package.json
RUN npm ci --omit=dev && npm cache clean --force

# Stage 2: Install full dev+prod dependencies and compile @reposphere/core + API dist
FROM base AS builder
COPY package.json package-lock.json ./
COPY packages/core/package.json packages/core/package.json
COPY cli/package.json cli/package.json
RUN npm ci
COPY packages/core/tsconfig.json packages/core/tsconfig.json
COPY packages/core/src packages/core/src
COPY tsconfig.json ./
COPY src src
RUN npm -w @reposphere/core run build && npx tsc

# Stage 3: Minimal non-root runtime image
FROM base AS runtime

ENV NODE_ENV=production
ENV PORT=3002

LABEL org.opencontainers.image.source="https://github.com/DISHA7-debug/VCS-Backend"
LABEL org.opencontainers.image.description="RepoSphere VCS API Server"
LABEL org.opencontainers.image.licenses="MIT"

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/packages/core/package.json ./packages/core/package.json
COPY --from=builder /app/packages/core/dist ./packages/core/dist
COPY --from=builder /app/dist ./dist

USER node

EXPOSE 3002

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || '3002') + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/src/server.js"]
