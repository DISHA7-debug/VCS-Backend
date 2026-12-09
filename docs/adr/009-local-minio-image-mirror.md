# ADR 009: Local S3-Compatible Object Store Image Choice (`pgsty/minio`)

- **Status:** Accepted (2026-12-09)
- **Context:** Phase -1 local infrastructure requires an S3-compatible object store running in Docker Compose without cloud credentials, supporting both `linux/arm64` (Apple Silicon M5) and `linux/amd64` (CI/x86).

## Problem

When bringing up `docker-compose.yml`, pulling the upstream `minio/minio:latest` and `minio/mc:latest` repositories from Docker Hub failed with `pull access denied for minio/mc, repository does not exist or may require 'docker login'`. Official MinIO repositories were removed from Docker Hub, and anonymous pulls from `quay.io/minio/minio` / `quay.io/minio/mc` failed in our environment.

## Decision

Use the multi-arch (`linux/amd64` and `linux/arm64`) `pgsty/minio` and `pgsty/mc` images pinned by exact immutable SHA-256 digest in `docker-compose.yml` for local development only.

## Alternatives Considered

1. **`quay.io/minio/minio` / `quay.io/minio/mc`:** Failed anonymous `docker manifest inspect` checks; requiring a Quay account or manual login breaks one-command `docker compose up`.
2. **Chainguard (`cgr.dev/chainguard/minio`):** Officially maintained and minimal (`amd64`/`arm64`), but distroless (no shell or `mc` binary inside the container, and runs as UID `65532`), complicating the `minio-init` bucket bootstrap script and healthcheck.
3. **LocalStack / RustFS / SeaweedFS:** Viable S3-compatible alternatives, but changing the S3 emulator introduces extra configuration differences compared to standard MinIO API/console ports (`9000`/`9001`).

## Trade-offs & Mitigations

- **Third-party mirror trust:** `pgsty/minio` is a community-maintained mirror rather than an upstream MinIO release channel. To mitigate mutable `:latest` tag risk (supply-chain tampering or unexpected breaking changes), we **pin exact immutable `@sha256:...` digests** in `docker-compose.yml`, bind ports strictly to `127.0.0.1`, and use this container **only in local development** (production uses AWS S3 behind the `StorageProvider` interface).
- **Reversibility:** Switching back to another S3-compatible container image only requires changing the `minio` / `minio-init` service blocks in `docker-compose.yml`.
