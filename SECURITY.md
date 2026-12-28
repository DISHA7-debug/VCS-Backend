# Security Policy

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities, leaked credentials, authorization bypasses, or XSS/injection bugs.

Instead, please contact the repository maintainer privately via GitHub Security Advisories (`Security -> Advisories -> Report a vulnerability`) or direct private contact with:

1. Affected endpoint, module, or workflow
2. Clear reproduction steps or proof-of-concept request
3. Impact assessment (data exposure, privilege escalation, storage abuse)

We aim to acknowledge reports within 48 hours and remediate confirmed issues promptly.

## Key Built-In Security Invariants

- Short-lived JWT access tokens (`15m`) stay in client memory; rotating refresh tokens live in `HttpOnly; SameSite=Lax` cookies with family-wide reuse revocation.
- Personal Access Tokens (`rsp_...`) are stored only as HMAC-SHA256 hashes and are forbidden from managing other PATs or sessions.
- Private repository routes return `404 NOT_FOUND` rather than `403` to prevent repository existence enumeration.
- All blob uploads and downloads use short-lived presigned/SAS URLs after authorization checks; server re-verifies SHA-256 digests and sizes before finalizing commits.
- Gitleaks secret scanning and `npm audit --omit=dev --audit-level=high` run on every PR.
