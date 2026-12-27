# RepoSphere Azure Deployment Plan (Azure for Students)

> **Status:** Feasibility test passed (`Storage Account` + private container + `Container Apps` environment + quickstart app succeeded in **`eastasia`**; test Container App, environment, and Log Analytics workspace deleted to preserve credit). **Nothing is provisioned or deployed by this document**, and **zero secrets live in this repository**.

---

## 1. Confirmed Target Stack & Resource Names

| Component | Target Choice | Confirmed Details |
| --- | --- | --- |
| **Azure Region** | **`eastasia`** | Verified allowed under Azure for Students subscription |
| **Resource Group** | **`reposphere-rg`** | Single dedicated resource group |
| **Object Storage** | **Azure Blob Storage (`repospherestore123`)** | `Standard_LRS`, private container `reposphere-blobs`, `STORAGE_PROVIDER=azure` (User Delegation SAS `<= 300s`, `w` upload / `r` download); **Cloudflare R2** (`r2`) and **MinIO** (`minio`) stay supported |
| **API Compute** | **Azure Container Apps (`ca-reposphere-api`)** | Consumption plan, **`minReplicas: 0`** by default (scale to zero), `maxReplicas: 1`, `0.25 vCPU / 0.5 GiB` |
| **Container Registry** | **Public GHCR (`ghcr.io/disha7-debug/vcs-backend`)** | Built by `.github/workflows/docker-ghcr.yml`; deploys pin exact commit SHA tag (`sha-<40-char-sha>`) |
| **Database** | **MongoDB Atlas `M0`** | Hosted on **AWS Mumbai (`ap-south-1`)**, TLS SRV, least-privilege app user |
| **Frontend & Proxy** | **Vercel** | Same-origin `/api/v1/:path*` rewrite pointing to ACA FQDN (`TRUST_PROXY=2`) |
| **Email** | **Brevo SMTP** | `smtp-relay.brevo.com:587` (`SMTP_URL` + verified `SES_FROM`) |
| **Maintenance** | **GitHub Actions Cron** | `npm run sweep:orphans` via dedicated OIDC sweep identity |

---

## 2. Azure Cloud Shell / Portal Provisioning Commands

Open **Azure Portal -> Cloud Shell (Bash)** and set exact resource names once:

```bash
az account show --query "{name:name, id:id, state:state}" -o table
az extension add --name containerapp --upgrade

export AZ_REGION="eastasia"
export AZ_RG="reposphere-rg"
export AZ_STORAGE="repospherestore123"
export AZ_CONTAINER="reposphere-blobs"
export AZ_LOGS="law-reposphere-prod"
export AZ_ENV="cae-reposphere-prod"
export AZ_APP="ca-reposphere-api"

# Replace after creating your Vercel project
export APP_ORIGIN="https://<your-frontend>.vercel.app"
```

---

### 2.1 Resource Group & Private Storage Account (Zero Storage CORS Needed)

```bash
az group create --name "$AZ_RG" --location "$AZ_REGION"

az storage account create \
  --name "$AZ_STORAGE" \
  --resource-group "$AZ_RG" \
  --location "$AZ_REGION" \
  --sku Standard_LRS \
  --kind StorageV2 \
  --min-tls-version TLS1_2 \
  --allow-blob-public-access false \
  --https-only true

az storage container create \
  --name "$AZ_CONTAINER" \
  --account-name "$AZ_STORAGE" \
  --auth-mode login \
  --public-access off
```

> **Storage CORS policy:** **Do NOT add any Storage CORS rule.** The RepoSphere CLI uploads and downloads over Node `fetch` (unaffected by CORS), and the web UI downloads binary/raw attachments via standard browser link navigation (`<a download target="_blank" rel="noopener noreferrer">`) rather than browser XHR/`fetch()`. Keeping zero CORS rules minimizes attack surface. If a future UI feature uses browser JS `fetch()` against blobs, add a single rule restricted strictly to your exact Vercel origin (`$APP_ORIGIN`) and method **`GET`** only.

---

### 2.2 Minimal Log Analytics & Container Apps Environment

Keep Log Analytics minimal (**`0.1 GB/day` cap**, **30-day retention**, inside Azure's 5 GB/month free allowance):

```bash
az monitor log-analytics workspace create \
  --resource-group "$AZ_RG" \
  --workspace-name "$AZ_LOGS" \
  --location "$AZ_REGION" \
  --retention-time 30 \
  --quota 0.1

LAW_ID=$(az monitor log-analytics workspace show \
  --resource-group "$AZ_RG" --workspace-name "$AZ_LOGS" --query customerId -o tsv)
LAW_KEY=$(az monitor log-analytics workspace get-shared-keys \
  --resource-group "$AZ_RG" --workspace-name "$AZ_LOGS" --query primarySharedKey -o tsv)

az containerapp env create \
  --name "$AZ_ENV" \
  --resource-group "$AZ_RG" \
  --location "$AZ_REGION" \
  --logs-workspace-id "$LAW_ID" \
  --logs-workspace-key "$LAW_KEY"
```

---

### 2.3 Prepare Required Secrets (Never Commit to Repo or Paste in Chat)

1. **[ACTION REQUIRED — PASTE SECRET] MongoDB Atlas (`M0`, AWS Mumbai `ap-south-1`):**
   - **Where:** MongoDB Atlas -> *Database Access*:
     - Create API user `reposphere-api` (`readWrite` on database `reposphere` only, strong generated password).
     - Create dedicated orphan-sweep user `reposphere-sweep` using the minimal Custom Role in §3 (`ORPHAN_SWEEP_MONGODB_URI`).
   - *Network Access:* `0.0.0.0/0` while Container Apps has no static NAT egress, paired with TLS SRV + strong unique credentials.
   - *Connect -> Drivers -> Copy SRV strings*.
2. **[ACTION REQUIRED — PASTE SECRET] Brevo SMTP URL (`SMTP_URL`):**
   - **Where:** Brevo Dashboard -> *Senders, Domains & IPs -> Senders* (verify `SES_FROM`) -> *SMTP & API -> SMTP tab* -> copy **SMTP Login** (URL-encode `@` as `%40`) and **SMTP Key**.
   - Format: `smtp://<url-encoded-brevo-login>:<brevo-smtp-key>@smtp-relay.brevo.com:587`
3. **[ACTION REQUIRED — GENERATE & PASTE SECRET] Auth Signing Secrets:**
   ```bash
   openssl rand -hex 32   # JWT_ACCESS_SECRET
   openssl rand -hex 32   # REFRESH_TOKEN_PEPPER
   ```

---

### 2.4 GHCR Public Visibility Note & Container App Creation

> **Important GHCR Default:** GitHub Container Registry packages may default to **Private** when first pushed from `.github/workflows/docker-ghcr.yml`. After the first push to `main`, change package visibility to **Public once** in **GitHub -> Packages -> `vcs-backend` -> Package settings -> Danger Zone -> Change visibility -> Public** so Azure Container Apps can pull images anonymously by commit SHA tag (`ghcr.io/disha7-debug/vcs-backend:sha-<40-char-sha>`) without storing a registry credential. `:latest` is built only as a convenience alias; deployments should always roll out the exact commit SHA tag.

Find the latest `main` commit SHA and deploy `ca-reposphere-api`:

```bash
export DEPLOY_SHA="<40-char-main-commit-sha>"

# Secrets are read securely at prompt (or pasted via Azure Portal -> Container App -> Secrets)
read -rs -p "Paste MONGODB_URI: " SECRET_MONGODB_URI; echo
read -rs -p "Paste JWT_ACCESS_SECRET: " SECRET_JWT_ACCESS_SECRET; echo
read -rs -p "Paste REFRESH_TOKEN_PEPPER: " SECRET_REFRESH_TOKEN_PEPPER; echo
read -rs -p "Paste Brevo SMTP_URL: " SECRET_SMTP_URL; echo

az containerapp create \
  --name "$AZ_APP" \
  --resource-group "$AZ_RG" \
  --environment "$AZ_ENV" \
  --image "ghcr.io/disha7-debug/vcs-backend:sha-${DEPLOY_SHA}" \
  --target-port 3002 \
  --ingress external \
  --min-replicas 0 \
  --max-replicas 1 \
  --cpu 0.25 \
  --memory 0.5Gi \
  --system-assigned \
  --secrets \
    "mongodb-uri=$SECRET_MONGODB_URI" \
    "jwt-access-secret=$SECRET_JWT_ACCESS_SECRET" \
    "refresh-token-pepper=$SECRET_REFRESH_TOKEN_PEPPER" \
    "smtp-url=$SECRET_SMTP_URL" \
  --env-vars \
    NODE_ENV=production \
    PORT=3002 \
    APP_URL="$APP_ORIGIN" \
    API_URL="$APP_ORIGIN" \
    CORS_ORIGINS="$APP_ORIGIN" \
    STORAGE_PROVIDER=azure \
    AZURE_STORAGE_ACCOUNT_NAME="$AZ_STORAGE" \
    AZURE_STORAGE_CONTAINER="$AZ_CONTAINER" \
    AZURE_STORAGE_SAS_TTL_SECONDS=300 \
    TRUST_PROXY=2 \
    REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS=true \
    SES_FROM="<your-verified-brevo-sender>" \
    MONGODB_URI=secretref:mongodb-uri \
    JWT_ACCESS_SECRET=secretref:jwt-access-secret \
    REFRESH_TOKEN_PEPPER=secretref:refresh-token-pepper \
    SMTP_URL=secretref:smtp-url

unset SECRET_MONGODB_URI SECRET_JWT_ACCESS_SECRET SECRET_REFRESH_TOKEN_PEPPER SECRET_SMTP_URL

ACA_FQDN=$(az containerapp show --name "$AZ_APP" --resource-group "$AZ_RG" --query properties.configuration.ingress.fqdn -o tsv)
echo "Container App URL: https://$ACA_FQDN"
```

> **[ACTION REQUIRED — PASTE SECRET] Editing secrets in Portal:** *Azure Portal -> `ca-reposphere-api` -> Application -> **Secrets** -> Add/Update -> **Environment variables** -> Reference secret (`secretref:...`)*.

#### Managed Identity Role Assignments (User Delegation Key + Blob Data)

`AzureBlobStorageProvider` calls `getUserDelegationKey` (`Microsoft.Storage/storageAccounts/blobServices/generateUserDelegationKey/action`, an account-level action) and performs blob reads/writes/deletes inside `reposphere-blobs`:

```bash
MI_PRINCIPAL_ID=$(az containerapp show \
  --name "$AZ_APP" --resource-group "$AZ_RG" --query identity.principalId -o tsv)

STORAGE_ACCOUNT_SCOPE=$(az storage account show \
  --name "$AZ_STORAGE" --resource-group "$AZ_RG" --query id -o tsv)

CONTAINER_SCOPE="${STORAGE_ACCOUNT_SCOPE}/blobServices/default/containers/${AZ_CONTAINER}"

# 1. Mint User Delegation Keys on repospherestore123 (no data access to other containers)
az role assignment create \
  --assignee-object-id "$MI_PRINCIPAL_ID" \
  --assignee-principal-type ServicePrincipal \
  --role "Storage Blob Delegator" \
  --scope "$STORAGE_ACCOUNT_SCOPE"

# 2. Blob read/write/list/delete scoped strictly to reposphere-blobs
az role assignment create \
  --assignee-object-id "$MI_PRINCIPAL_ID" \
  --assignee-principal-type ServicePrincipal \
  --role "Storage Blob Data Contributor" \
  --scope "$CONTAINER_SCOPE"
```

---

### 2.5 Disable Shared Key Access After First Verified Managed-Identity Deployment

Keep shared key access enabled briefly during initial bring-up for Portal Storage Browser verification, then **disable shared keys permanently** right after the smoke test (§7) passes using Managed Identity:

```bash
az storage account update \
  --name "$AZ_STORAGE" \
  --resource-group "$AZ_RG" \
  --allow-shared-key-access false
```

- **Portal equivalent:** *Storage Account `repospherestore123` -> Settings -> Configuration -> Allow storage account key access -> **Disabled** -> Save*.
- **Verify:** `az storage container list --account-name "$AZ_STORAGE" --auth-mode key` fails with `KeyBasedAuthenticationNotPermitted`, while CLI push/clone continues issuing User Delegation SAS tokens cleanly.

---

## 3. Split GitHub OIDC Federated Identities (Least Privilege)

Create **two separate Entra ID applications and federated identities** so deploy automation has **zero** blob access and scheduled orphan sweep has **zero** Container App control-plane access:

```bash
SUBSCRIPTION_ID=$(az account show --query id -o tsv)
TENANT_ID=$(az account show --query tenantId -o tsv)
ACA_SCOPE="/subscriptions/${SUBSCRIPTION_ID}/resourceGroups/${AZ_RG}/providers/Microsoft.App/containerApps/${AZ_APP}"
STORAGE_SCOPE=$(az storage account show --name "$AZ_STORAGE" --resource-group "$AZ_RG" --query id -o tsv)
CONTAINER_SCOPE="${STORAGE_SCOPE}/blobServices/default/containers/${AZ_CONTAINER}"
```

### Identity A: `reposphere-deploy-oidc` (Container App Image Rollout Only)

Restricted strictly to the named GitHub Environment **`production`** (configured in GitHub *Settings -> Environments -> `production`* with **Deployment branches: Selected branches -> `main`**):

```bash
DEPLOY_APP_ID=$(az ad app create --display-name "reposphere-deploy-oidc" --query appId -o tsv)
DEPLOY_SP_ID=$(az ad sp create --id "$DEPLOY_APP_ID" --query id -o tsv)

# Scoped strictly to the single Container App ca-reposphere-api (no Storage/RG-wide access)
az role assignment create \
  --assignee-object-id "$DEPLOY_SP_ID" \
  --assignee-principal-type ServicePrincipal \
  --role "Contributor" \
  --scope "$ACA_SCOPE"

az ad app federated-credential create \
  --id "$DEPLOY_APP_ID" \
  --parameters "{
    \"name\": \"github-prod-env\",
    \"issuer\": \"https://token.actions.githubusercontent.com\",
    \"subject\": \"repo:DISHA7-debug/VCS-Backend:environment:production\",
    \"description\": \"Allow only main-restricted production environment to update ca-reposphere-api\",
    \"audiences\": [\"api://AzureADTokenExchange\"]
  }"
```

*(Because the GHCR image is public, Container Apps pulls `ghcr.io/disha7-debug/vcs-backend:sha-<sha>` anonymously with no registry credential or ACR role.)*

### Identity B: `reposphere-sweep-oidc` (Orphan Blob Cleanup Only)

Restricted strictly to **`main`** (or a `maintenance` GitHub Environment limited to `main`) with **container-only** blob list/delete access (`Storage Blob Data Contributor` on `reposphere-blobs`, **no** `Storage Blob Delegator`, **no** Container App access):

```bash
SWEEP_APP_ID=$(az ad app create --display-name "reposphere-sweep-oidc" --query appId -o tsv)
SWEEP_SP_ID=$(az ad sp create --id "$SWEEP_APP_ID" --query id -o tsv)

az role assignment create \
  --assignee-object-id "$SWEEP_SP_ID" \
  --assignee-principal-type ServicePrincipal \
  --role "Storage Blob Data Contributor" \
  --scope "$CONTAINER_SCOPE"

az ad app federated-credential create \
  --id "$SWEEP_APP_ID" \
  --parameters "{
    \"name\": \"github-main-sweep\",
    \"issuer\": \"https://token.actions.githubusercontent.com\",
    \"subject\": \"repo:DISHA7-debug/VCS-Backend:ref:refs/heads/main\",
    \"description\": \"Scheduled orphan blob sweep on main\",
    \"audiences\": [\"api://AzureADTokenExchange\"]
  }"
```

### GitHub Repository Variables & Secrets to Create

Configure under **GitHub -> `DISHA7-debug/VCS-Backend` -> Settings -> Secrets and variables -> Actions**:

| Kind | Name | Secret? | Value | Used By |
| --- | --- | --- | --- | --- |
| **Variable** | `DEPLOY_ENABLED` | No | `'false'` (or unset until §2 setup completes; set `'true'` to enable Azure deploys) | Deploy gate in `.github/workflows/docker-ghcr.yml` |
| **Variable** | `AZURE_TENANT_ID` | No | `$TENANT_ID` | Both OIDC workflows |
| **Variable** | `AZURE_SUBSCRIPTION_ID` | No | `$SUBSCRIPTION_ID` | Both OIDC workflows |
| **Variable** | `AZURE_DEPLOY_CLIENT_ID` | No | `$DEPLOY_APP_ID` | Deploy workflow (`production` env) |
| **Variable** | `AZURE_SWEEP_CLIENT_ID` | No | `$SWEEP_APP_ID` | Orphan sweep cron workflow |
| **Variable** | `AZURE_RESOURCE_GROUP` | No | `reposphere-rg` | Deploy workflow |
| **Variable** | `AZURE_CONTAINER_APP` | No | `ca-reposphere-api` | Deploy workflow |
| **Variable** | `AZURE_STORAGE_ACCOUNT_NAME` | No | `repospherestore123` | Orphan sweep cron workflow |
| **Variable** | `AZURE_STORAGE_CONTAINER` | No | `reposphere-blobs` | Orphan sweep cron workflow |
| **Secret** | `ORPHAN_SWEEP_MONGODB_URI` | **Yes** | **[ACTION REQUIRED — PASTE SECRET]** Atlas URI for dedicated `reposphere-sweep` user | Orphan sweep cron workflow |

### Orphan Sweep MongoDB Privileges (`ORPHAN_SWEEP_MONGODB_URI` Writes)

`npm run sweep:orphans` (`src/jobs/orphanSweep.ts`) **writes to MongoDB** when releasing expired push sessions (only `--dry-run` is read-only):
- **Reads:** `repoblobs` (`find`), `pushsessions` (`find`)
- **Writes** (via `sweepExpiredPushSessions` -> `releaseRepoStorageBytes`):
  - `pushsessions`: `find` + `update` (sets `status: "released"` on expired `pending` sessions)
  - `repositories`: `update` (decrements `sizeBytes`)
  - `users`: `update` (decrements `counts.storageBytes`)

Create a separate Atlas DB user **`reposphere-sweep`** under *Database Access -> Custom Roles* (supported on `M0`) with custom role `reposphereSweep` scoped solely to database `reposphere` and exact collection actions:
- `repoblobs`: `find`
- `pushsessions`: `find`, `update`
- `repositories`: `update`
- `users`: `update`

*(Zero delete rights on any collection, and zero access to `commits`, `branches`, `issues`, `personalaccesstokens`, `refreshtokens`, `actiontokens`, or `auditlogs`.)*

### Deploy Gate (`DEPLOY_ENABLED == 'true'`) & Reference Workflows

`.github/workflows/docker-ghcr.yml` separates image publishing from deployment:
- The `docker` job **always runs independently** on pushes to `main` (builds, checks hygiene, runs non-blocking Trivy summary, pushes `sha-<40-char-sha>` and convenience `:latest` to GHCR).
- The `deploy` job runs **`needs: [docker]`** and is gated strictly by **`if: github.event_name == 'push' && github.ref == 'refs/heads/main' && vars.DEPLOY_ENABLED == 'true'`** targeting GitHub Environment **`production`**, so nothing deploys automatically until you set `DEPLOY_ENABLED=true`.

```yaml
# Scheduled orphan sweep (runs on main; zero Azure storage keys)
on:
  schedule:
    - cron: "15 */6 * * *"
  workflow_dispatch:

jobs:
  orphan-sweep:
    runs-on: ubuntu-latest
    permissions:
      id-token: write
      contents: read
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version-file: ".nvmrc"
          cache: "npm"
      - run: npm ci
      - uses: azure/login@v3.1.1
        with:
          client-id: ${{ vars.AZURE_SWEEP_CLIENT_ID }}
          tenant-id: ${{ vars.AZURE_TENANT_ID }}
          subscription-id: ${{ vars.AZURE_SUBSCRIPTION_ID }}
      - name: Run orphan sweep
        env:
          NODE_ENV: production
          STORAGE_PROVIDER: azure
          AZURE_STORAGE_ACCOUNT_NAME: ${{ vars.AZURE_STORAGE_ACCOUNT_NAME }}
          AZURE_STORAGE_CONTAINER: ${{ vars.AZURE_STORAGE_CONTAINER }}
          MONGODB_URI: ${{ secrets.ORPHAN_SWEEP_MONGODB_URI }}
        run: npm run sweep:orphans
```

---

## 4. Vercel Same-Origin Proxy & `TRUST_PROXY`

```
Client (X) ──▶ Vercel Edge Proxy ──▶ Azure Container Apps Envoy ──▶ Express API
```

- In `VCS-Frontend/vercel.json`:
  ```json
  {
    "rewrites": [
      {
        "source": "/api/v1/:path*",
        "destination": "https://<ca-reposphere-api>.<eastasia-domain>.azurecontainerapps.io/api/v1/:path*"
      }
    ]
  }
  ```
- **Vercel Env Vars:** Leave `VITE_API_URL` empty (relative `/api/v1`) and ensure CSP `connect-src 'self' https://repospherestore123.blob.core.windows.net` if needed, leaving `COOKIE_DOMAIN` unset so auth cookies remain first-party to the Vercel origin.
- **`TRUST_PROXY=2`:** Vercel appends client IP to `X-Forwarded-For`; ACA Envoy appends Vercel's egress IP -> 2 hops before Express. Point both web frontend and CLI at `$APP_ORIGIN` (`https://<your-frontend>.vercel.app`) so all callers take the same 2-hop path cleanly. (If using a custom domain `app.<domain>` + `api.<domain>` without Vercel proxy, switch to `TRUST_PROXY=1` and `COOKIE_DOMAIN=.<domain>`.)
- **In-memory rate-limit limitation:** `express-rate-limit` uses in-memory storage on the single replica (`maxReplicas: 1`), so **rate-limit counters reset whenever Container Apps scales to `0` replicas or restarts**. Track multi-instance / persistent rate limiting under **Gate §3** in [`docs/deploy-gates.md`](./deploy-gates.md#3-multi-instance-rate-limiting-cache--session-store-blocking) (Redis store).

---

## 5. Cold-Start Handling & Container Sizing (`argon2` Memory)

- With `minReplicas: 0`, idle periods incur **~2–5s** cold wake on first request while Container Apps starts a micro-VM and connects to MongoDB Atlas (`ap-south-1`).
- `/healthz` binds immediately (`200 {"status":"ok"}`), CLI retries transient 5xx/network hiccups via `withRetryBackoff`, and the frontend uses loading skeletons + Retry buttons.
- Only switch `minReplicas` to `1` temporarily right before live demos (`az containerapp update --name ca-reposphere-api --resource-group reposphere-rg --min-replicas 1`), and return it to `0` immediately after.
- **Container memory sizing (`argon2id`):** Password hashing/verification in `src/modules/auth/password.ts` uses `argon2id` with **`memoryCost: 19456` KiB (~19 MiB per concurrent hash/verify)** (`timeCost: 2`, `parallelism: 1`). Alongside baseline Node 26 + Mongoose RSS inside the initial `0.25 vCPU / 0.5 GiB` container, bursts of concurrent registrations or logins tighten memory headroom. Check working-set memory and container restart/OOM logs during the post-deploy smoke test (§8); if memory pressure or OOM kills appear, resize up to **`0.5 vCPU / 1.0 GiB`** as the fallback:
  ```bash
  az containerapp update --name "$AZ_APP" --resource-group "$AZ_RG" --cpu 0.5 --memory 1.0Gi
  ```

---

## 6. Cost Guardrails & `minReplicas = 1` Credit Estimates

> **Disclaimer:** Every dollar figure below is an **approximate estimate** for Consumption-plan billing and **must be verified against the official [Azure Pricing Calculator](https://azure.microsoft.com/en-us/pricing/calculator/)** for **`eastasia`** before relying on it for budget sizing.

### Baseline Monthly Free Allowances (Verify Current Terms)
- **Container Apps Consumption:** First ~**180,000 vCPU-seconds**, **360,000 GiB-seconds**, and **2,000,000 HTTP requests** per month are included free per subscription.
- **Log Analytics:** First **5 GB/month** ingestion included free (`0.1 GB/day` cap stays far under 5 GB/mo).
- **Scale-to-zero (`minReplicas: 0`):** Idle compute/memory accrues ~**\$0.00/month**.

### What Costs Credit When `minReplicas = 1`
Setting `minReplicas = 1` keeps one `0.25 vCPU / 0.5 GiB` replica allocated 24×7 (`2,592,000` seconds per 30-day month):
1. **vCPU (Idle vs Active):** Idle warm replicas consume vCPU at Azure's lower **idle rate** (roughly `~$0.000003 / vCPU-sec` estimated) and switch to the ~8× higher **active rate** (`~$0.000024 / vCPU-sec` estimated) whenever CPU > `0.01` cores or network ingress > `1 KB/s`. At `0.25 vCPU`, 24×7 = `648,000 vCPU-sec/mo` (`468,000` above the `180k` grant -> estimated **~\$1.40/month** idle, higher if active).
2. **Memory (Flat Rate Always Charged Above Free Grant):** Memory has **no idle discount** and is charged continuously (`~$0.000003 / GiB-sec` estimated). At `0.5 GiB`, 24×7 = `1,296,000 GiB-sec/mo` (`936,000` above the `360k` grant -> estimated **~\$2.81/month**).
3. **Estimated total 24×7 `minReplicas = 1` (`0.25 vCPU / 0.5 GiB`) spend:** **~\$4.21/month estimated** (vs ~**\$0/month** with `minReplicas = 0` under demo traffic). Always verify exact `eastasia` rates in the Azure Pricing Calculator.

### Keep Explicitly OFF & Budget Alert
Keep ACR, Dedicated Workload Profiles, Azure Cache for Redis, Azure Cosmos DB, Front Door, App Gateway, and NAT Gateway **off**. Create a \$20/month budget alert:

```bash
az consumption budget create \
  --budget-name "reposphere-student-guardrail" \
  --amount 20 \
  --time-grain Monthly \
  --category Cost \
  --start-date "$(date -u +%Y-%m-01T00:00:00Z)" \
  --end-date "2027-12-31T23:59:59Z"
```

Read weekly spend in **Azure Portal -> Cost Management + Billing -> Cost analysis -> Group by: Service name**.

---

## 7. Secret Rotation Runbook

Every secret lives strictly in **Container Apps Secrets** or **GitHub Actions Secrets** (never git):

| Secret | Rotation Steps (Zero / Minimal Disruption) | Impact |
| --- | --- | --- |
| **`JWT_ACCESS_SECRET`** | Generate new `openssl rand -hex 32` -> update `jwt-access-secret` in *Container App -> Secrets* -> deploy/restart active revision. | Existing access tokens (`<= 15m` TTL) fail validation; frontend silently re-mints via valid `rsp_refresh` cookie without user logout. |
| **`REFRESH_TOKEN_PEPPER`** | Generate new `openssl rand -hex 32` -> update `refresh-token-pepper` in *Container App -> Secrets* -> restart revision. | Stored SHA-256 HMAC hashes mismatch immediately; **all browser sessions sign out** cleanly and must log back in once. Rotate during quiet hours or after a suspected leak. |
| **`MONGODB_URI` & `ORPHAN_SWEEP_MONGODB_URI`** | Zero-downtime dual-user overlap: (1) Create a second Atlas DB user (`reposphere-app-v2`, `readWrite` on `reposphere`); (2) Update Container App secret `mongodb-uri` and GitHub secret `ORPHAN_SWEEP_MONGODB_URI`; (3) Confirm `/healthz` + a test request succeed; (4) Delete old Atlas DB user. | **Zero downtime**. |
| **`SMTP_URL` (Brevo SMTP Key)** | (1) Generate a new SMTP key in Brevo (keep old active); (2) Update `smtp-url` in *Container App -> Secrets*; (3) Trigger a test verification/forgot-password email; (4) Revoke old key in Brevo. | **Zero downtime**. |
| **User PATs (`rsp_...`) & OIDC** | Users revoke/recreate compromised PATs under *Settings -> Access Tokens*. GitHub OIDC uses ephemeral signed JWTs (no static Azure client secret to rotate; audit Entra Federated Credential subjects periodically). | Per-token revocation only. |

---

## 8. Post-Deploy Smoke Test & Cross-Region Latency Measurement

Run after deployment (once warm after cold start):

```bash
export LIVE_API="https://<your-frontend>.vercel.app"

# 1. Health & Auth sanity
curl -sf "https://$ACA_FQDN/healthz" && echo ""
curl -s -o /dev/null -w "auth/me HTTP=%{http_code}\n" "$LIVE_API/api/v1/auth/me"   # Expect 401

# 2. Register or sign in on $LIVE_API, confirm Brevo verification email arrives,
#    create public repo "smoke-azure", push via CLI, then mint a PAT (repo:read, repo:write).

# 3. Real CLI push -> fresh clone -> byte-identical diff check
npm -w @reposphere/core run build && npm -w @disha7-debug/reposphere run build
export REPOSPHERE_CLI="node $(pwd)/cli/dist/cli.js"

SMOKE_DIR=$(mktemp -d)
mkdir -p "$SMOKE_DIR/src/nested"
printf "hello azure eastasia\n" > "$SMOKE_DIR/src/README.md"
printf '{"smoke":true}\n' > "$SMOKE_DIR/src/nested/data.json"

cd "$SMOKE_DIR/src"
$REPOSPHERE_CLI login --api "$LIVE_API" --token-stdin <<< "<PASTE_YOUR_PAT_ONCE>"
$REPOSPHERE_CLI init --remote "$LIVE_API/<your-username>/smoke-azure" --branch main
$REPOSPHERE_CLI add .
$REPOSPHERE_CLI commit -m "smoke test push to Azure eastasia"
$REPOSPHERE_CLI push main

$REPOSPHERE_CLI clone "$LIVE_API/<your-username>/smoke-azure" "$SMOKE_DIR/cloned"
diff -qr -x .reposphere "$SMOKE_DIR/src" "$SMOKE_DIR/cloned"
echo "diff exit=$? (expected 0)"
rm -rf "$SMOKE_DIR"

# 4. Cross-region TTFB benchmark: Client -> Vercel -> ACA (eastasia) -> Atlas (AWS Mumbai ap-south-1)
#    Run 3 warm requests each for Repo List and Commit List:
for i in 1 2 3; do
  curl -s -o /dev/null \
    -w "repo-list#$i status=%{http_code} ttfb=%{time_starttransfer}s total=%{time_total}s\n" \
    "$LIVE_API/api/v1/repos?limit=20"
  curl -s -o /dev/null \
    -w "commit-list#$i status=%{http_code} ttfb=%{time_starttransfer}s total=%{time_total}s\n" \
    "$LIVE_API/api/v1/repos/<your-username>/smoke-azure/commits?limit=20"
done

# 5. Check container memory usage after register / login (argon2 ~19 MiB/hash)
az containerapp logs show --name "$AZ_APP" --resource-group "$AZ_RG" --tail 50
# Also check Azure Portal -> ca-reposphere-api -> Monitoring -> Metrics -> Working Set Bytes;
# upgrade to `--cpu 0.5 --memory 1.0Gi` if close to the 0.5 GiB cap.
```

### Cross-Region Latency Remediation Options (`eastasia` ACA <-> `ap-south-1` Mumbai Atlas)
Because Hong Kong (`eastasia`) to Mumbai (`ap-south-1`) adds **~70–90ms network RTT per sequential MongoDB round-trip**, endpoints performing 2–3 DB queries (`auth` / repo lookup / commit cursor) can see ~200–350ms extra TTFB. If measured TTFB exceeds target (e.g., > 500ms warm):
1. **Move Atlas `M0` cluster to AWS Singapore (`ap-southeast-1`)** *(recommended first)* — cuts `eastasia` <-> Atlas RTT roughly in half (~30–35ms) at zero extra cost (`$0/mo` `M0`).
2. **Co-locate API compute closer to Mumbai** — either deploy Container Apps in `centralindia` / `southindia` if allowed by student policy, or fall back to **Render Singapore (`ap-southeast`)**.
3. **Minimize sequential DB round-trips** — ensure compound indexes are built and hot read endpoints stay projection-lean (`RepoBlob`/`Commit` `.lean()` + `.maxTimeMS()`).
4. **Lock shared keys after verified push/clone** — run `az storage account update --name repospherestore123 --resource-group reposphere-rg --allow-shared-key-access false` (§2.5).

---

## 9. Supported Provider Fallbacks

- **Storage:** `STORAGE_PROVIDER=r2` (**Cloudflare R2** — 10 GB free/mo, zero egress fees) or `STORAGE_PROVIDER=minio` (local dev) / `s3` (AWS S3).
- **Compute:** **Render Web Service** (`TRUST_PROXY=1`).
- **Email:** **Resend** or **AWS SES** via `SMTP_URL`.
