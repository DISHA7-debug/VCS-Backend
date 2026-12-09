# Cloud Infrastructure Checklist (Task -1.3)

This checklist is for the **project owner** to recreate MongoDB Atlas and AWS resources for staging/production deployment. **Local development does not depend on any of these** — `docker compose up -d` provides MongoDB, MinIO (S3-compatible), Redis, and Mailpit locally.

> **Never commit secrets or paste credentials into git, logs, or chat.** Store values only in your hosting provider's environment variable settings (and your local `.env`, which is gitignored).

---

## 1. MongoDB Atlas

- [ ] Create an Atlas project (for example `reposphere`) and an `M0` free-tier cluster (or higher).
- [ ] Create a dedicated database user with **least privilege**: `readWrite` on the `reposphere` database only (use a strong randomly generated password).
- [ ] Configure **Network Access**: restrict to your API host's outbound IPs if static; if your PaaS uses dynamic IPs and you allow `0.0.0.0/0` for a demo, document the trade-off and enforce strong credentials + TLS.
- [ ] Copy the connection string and save it in your host env as `MONGODB_URI` (example format: `mongodb+srv://<user>:<password>@<cluster>.mongodb.net/reposphere?retryWrites=true&w=majority`).

---

## 2. AWS Account Hygiene

- [ ] Enable **MFA** on the AWS root user (and any IAM admin users).
- [ ] Confirm **no root access keys** exist.
- [ ] Set a **monthly billing budget alert** (for example \$5–\$10 USD) so unexpected traffic or misconfiguration notifies you early.

---

## 3. AWS S3 Bucket (Object Storage)

- [ ] Create a private S3 bucket (for example `reposphere-blobs-prod`) in your chosen region (for example `ap-south-1` or `us-east-1`).
- [ ] **Block Public Access:** ensure all four Block Public Access settings are **ON**.
- [ ] **Default Encryption:** enable server-side encryption (**SSE-S3** or SSE-KMS).
- [ ] **Lifecycle rule:** add a rule to abort incomplete multipart uploads after **1 day**.
- [ ] *(Only if browser direct uploads are enabled later)* Add a minimal bucket CORS rule restricted to your exact `APP_URL` origin and `PUT`/`GET` methods. The CLI does not need S3 CORS.

---

## 4. Least-Privilege IAM Identity

- [ ] Create a dedicated IAM user (or IAM role if hosting on AWS App Runner / ECS / EC2) for the API, e.g. `reposphere-api-prod`.
- [ ] Attach **only** this scoped inline policy (replace `YOUR_BUCKET_NAME`):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ObjectAccess",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"],
      "Resource": "arn:aws:s3:::YOUR_BUCKET_NAME/repos/*"
    },
    {
      "Sid": "ListBucket",
      "Effect": "Allow",
      "Action": ["s3:ListBucket"],
      "Resource": "arn:aws:s3:::YOUR_BUCKET_NAME",
      "Condition": { "StringLike": { "s3:prefix": ["repos/*"] } }
    }
  ]
}
```

- [ ] Generate an access key pair (only if not using an IAM role) and store `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` only in the host's secret manager.

---

## 5. Email (AWS SES) & Redis

- [ ] Verify a sender domain or email address in **AWS SES** (and request production access or verify test recipient addresses while in sandbox).
- [ ] Provision a managed **Redis** instance (with password/TLS) if deploying beyond local/single-instance dev.

---

## 6. Secrets & Host Environment Variables to Set

Generate fresh 32+ byte random secrets per environment (`openssl rand -hex 32`):

| Variable | Production Source / Notes |
|----------|---------------------------|
| `NODE_ENV` | `production` |
| `PORT` | Provided by host or `3002` |
| `MONGODB_URI` | Atlas SRV URI from Step 1 |
| `JWT_ACCESS_SECRET` | Random 64-char hex (`openssl rand -hex 32`) |
| `REFRESH_TOKEN_PEPPER` | Distinct random 64-char hex (`openssl rand -hex 32`) |
| `ACCESS_TOKEN_TTL` | `15m` |
| `REFRESH_TOKEN_TTL_DAYS` | `30` |
| `CORS_ORIGINS` | Exact frontend origin (e.g. `https://app.yourdomain.com`) |
| `COOKIE_DOMAIN` | Shared parent domain if using subdomains (e.g. `.yourdomain.com`) |
| `S3_BUCKET` | Bucket name from Step 3 |
| `S3_REGION` | Bucket AWS region (e.g. `ap-south-1`) |
| `S3_ENDPOINT` | **Leave unset** in production (used only for local MinIO) |
| `AWS_ACCESS_KEY_ID` | IAM user key from Step 4 (omit if using IAM role) |
| `AWS_SECRET_ACCESS_KEY` | IAM user secret from Step 4 (omit if using IAM role) |
| `REDIS_URL` | Managed Redis `rediss://...` URL |
| `SES_FROM` | Verified SES sender email |
| `SMTP_URL` | SES SMTP endpoint (or SES SDK config in Phase 1.9+) |
| `APP_URL` | Public frontend URL |
| `API_URL` | Public backend API URL |
