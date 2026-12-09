# RepoSphere Legacy CLI (Deprecated / Unshipped)

> **Status: DEPRECATED — DO NOT USE OR SHIP.**
>
> This folder preserves the original pre-rebuild `yargs` prototype for historical reference only. It still references `aws-sdk` v2 (End-of-Life) and uploads directly to a hardcoded bucket.
>
> - It is marked `"private": true`, excluded from root `package.json` and API builds, and never deployed.
> - **Phase 2.5** will rewrite the CLI in strict TypeScript using Personal Access Tokens (`Authorization: Bearer rsp_...`), content-addressed SHA-256 commits/trees, and direct HTTP `PUT`/`GET` presigned URLs issued by the API (so the CLI requires **zero AWS SDKs or IAM credentials**).
