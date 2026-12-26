# RepoSphere Azure Deployment Plan (Azure for Students)

> **Status:** Architecture & runbook plan only — no infrastructure has been provisioned and no secrets are stored in this repository.
> **Constraint:** Designed specifically for an **Azure for Students** subscription (\$100 credit, no credit card, policy-restricted regions/quotas) while keeping **Cloudflare R2** (`STORAGE_PROVIDER=r2`) and **AWS S3** (`STORAGE_PROVIDER=s3`) as drop-in fallbacks behind `StorageProvider`.

---

## 1. Target Architecture

```
                         Browser / CLI
                               │
                               ▼
              Vercel Edge (Frontend + /api/v1 rewrite proxy)
                               │
                               ▼
        Azure Container Apps Envoy Ingress (Consumption, HTTPS)
                               │
                               ▼
          RepoSphere API Container (ghcr.io/disha7-debug/vcs-backend)
          Non-root UID 1000, scale-to-zero (min-replicas 0)
           │                                       │
           │ System-Assigned                       │ SRV + TLS
           │ Managed Identity                      ▼
           │ (DefaultAzureCredential)        MongoDB Atlas (M0 Free)
           │
           ▼
   Azure Blob Storage (Private Container, User Delegation SAS <= 600s)
   ▲
   │  Direct client PUT / GET via short-lived SAS URL (blobs bypass API & Vercel)
   └──── Browser / CLI
```

### Key Choices
- **Compute:** **Azure Container Apps (Consumption plan)** with `min-replicas 0` (scales to zero when idle) and `max-replicas 1` initially so student credit is never burned when nobody is browsing.
- **Registry:** **GitHub Container Registry (`ghcr.io`)** published by `.github/workflows/docker-ghcr.yml` on `main` as a **public** package — eliminates Azure Container Registry (~\$5/month Basic SKU).
- **Object Storage:** **Azure Blob Storage** (Standard LRS, Hot tier, **Private** container, anonymous access disabled). The API uses its **System-Assigned Managed Identity** (`DefaultAzureCredential`) with the **Storage Blob Data Contributor** role to mint short-lived **User Delegation SAS** URLs (`<= 600s`). **Zero storage account keys or connection strings** exist in production environment variables.
- **CI/CD Auth:** **GitHub Actions OIDC (`azure/login@v2`)** backed by a Microsoft Entra **Federated Identity Credential** scoped strictly to `DISHA7-debug/VCS-Backend` branch `main` — zero long-lived `AZURE_CREDENTIALS` client secrets in GitHub Secrets.
- **Monitoring:** Minimal **Log Analytics workspace** linked to Container Apps with a `0.1 GB/day` daily cap and 30-day retention (well inside the 5 GB/month free allowance).
- **Deferred until Phase 4 / post-demo traffic:** Managed Redis (`express-rate-limit` runs single-instance in-memory safely while `max-replicas 1`), background worker containers (`npm run sweep:orphans` runs on demand or via scheduled GitHub Action / Container Apps Job), and Azure DNS/Front Door.

---

## 2. Exact Portal Steps & `az` CLI Commands

### 2.1 Choose an Allowed Region (Student Policy Check First)
Azure for Students subscriptions typically restrict deployments to a small set of policy-allowed regions per account. Check yours before creating anything:

```bash
az login

# 1. Confirm active subscription is "Azure for Students"
az account show --query "{name:name, id:id, state:state}" -o table

# 2. Check allowed locations from subscription policy assignments (or Resource Providers)
az policy assignment list --query "[].parameters.listOfAllowedLocations.value" -o json
az provider register --namespace Microsoft.App --wait
az provider register --namespace Microsoft.OperationalInsights --wait
az provider register --namespace Microsoft.Storage --wait
```

Pick one allowed region that supports Container Apps (commonly `eastus`, `westus2`, `centralus`, `westeurope`, `southeastasia`, or `centralindia`) and export it for the remaining commands:

```bash
export AZ_REGION="<allowed-region>"          # e.g. centralindia or eastus
export AZ_RG="rg-reposphere-prod"
export AZ_STORAGE="streposphere<unique>"     # 3-24 lowercase alphanumeric chars, globally unique
export AZ_CONTAINER="reposphere-blobs"
export AZ_LOGS="law-reposphere-prod"
export AZ_ENV="cae-reposphere-prod"
export AZ_APP="ca-reposphere-api"
```

---

### 2.2 Private Azure Blob Storage + CORS

**Portal path:** *Storage accounts -> Create -> Basics (Standard / LRS) -> Advanced: uncheck "Allow enabling anonymous access on individual containers" -> Networking: Public access from all networks (SAS URLs still govern every object) -> Data protection: keep soft-delete short (1–7 days) -> Review + Create -> Containers -> `+ Container` (`reposphere-blobs`, Anonymous access level: **Private**) -> Resource sharing (CORS) -> Blob service*.

**Equivalent `az` CLI:**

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

# Create private container (use --auth-mode login via Azure AD)
az storage container create \
  --name "$AZ_CONTAINER" \
  --account-name "$AZ_STORAGE" \
  --auth-mode login \
  --public-access off

# Browser direct-to-blob downloads/uploads require CORS on the Blob service
az storage cors add \
  --services b \
  --methods GET HEAD PUT \
  --origins "https://app.<your-domain>" "https://<your-vercel-app>.vercel.app" \
  --allowed-headers "content-type,x-ms-blob-type,x-ms-version" \
  --exposed-headers "content-length,etag,content-type" \
  --max-age 3600 \
  --account-name "$AZ_STORAGE"
```

> **Note:** Once Managed Identity RBAC (`Storage Blob Data Contributor`) is verified end-to-end, you may optionally set `--allow-shared-key-access false` on the storage account to disable account-key access entirely at the Azure control plane.

---

### 2.3 Minimal Log Analytics + Container Apps Environment + App (with Managed Identity)

```bash
# 1. Minimal Log Analytics workspace (30-day retention, 0.1 GB/day cap to stay free)
az monitor log-analytics workspace create \
  --resource-group "$AZ_RG" \
  --workspace-name "$AZ_LOGS" \
  --location "$AZ_REGION" \
  --retention-time 30 \
  --quota 0.1

LAW_ID=$(az monitor log-analytics workspace show --resource-group "$AZ_RG" --workspace-name "$AZ_LOGS" --query customerId -o tsv)
LAW_KEY=$(az monitor log-analytics workspace get-shared-keys --resource-group "$AZ_RG" --workspace-name "$AZ_LOGS" --query primarySharedKey -o tsv)

# 2. Container Apps Environment (Consumption only, zero dedicated workload profiles)
az containerapp env create \
  --name "$AZ_ENV" \
  --resource-group "$AZ_RG" \
  --location "$AZ_REGION" \
  --logs-workspace-id "$LAW_ID" \
  --logs-workspace-key "$LAW_KEY"
```

Before creating the Container App, set the GHCR package visibility to **Public** once after the first push to `main`:
- **GitHub Portal:** *Profile / Repo -> Packages -> `vcs-backend` -> Package settings -> Danger Zone -> Change visibility -> Public*.

Create the Container App with System-Assigned Managed Identity and scale-to-zero (`min-replicas 0`, `max-replicas 1`):

```bash
# Placeholder secrets at initial bootstrap; set real secret values via Azure Portal
# Container App -> Secrets (never echo secrets into shell history or commit to git)
az containerapp create \
  --name "$AZ_APP" \
  --resource-group "$AZ_RG" \
  --environment "$AZ_ENV" \
  --image "ghcr.io/disha7-debug/vcs-backend:latest" \
  --target-port 3002 \
  --ingress external \
  --min-replicas 0 \
  --max-replicas 1 \
  --cpu 0.25 \
  --memory 0.5Gi \
  --system-assigned \
  --env-vars \
    NODE_ENV=production \
    PORT=3002 \
    STORAGE_PROVIDER=azure \
    AZURE_STORAGE_ACCOUNT_NAME="$AZ_STORAGE" \
    AZURE_STORAGE_CONTAINER="$AZ_CONTAINER" \
    TRUST_PROXY=2 \
    REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS=true

# Grant the API container's Managed Identity permission to mint User Delegation SAS tokens
MI_PRINCIPAL_ID=$(az containerapp show --name "$AZ_APP" --resource-group "$AZ_RG" --query identity.principalId -o tsv)
STORAGE_SCOPE=$(az storage account show --name "$AZ_STORAGE" --resource-group "$AZ_RG" --query id -o tsv)

az role assignment create \
  --assignee-object-id "$MI_PRINCIPAL_ID" \
  --assignee-principal-type ServicePrincipal \
  --role "Storage Blob Data Contributor" \
  --scope "$STORAGE_SCOPE"
```

---

### 2.4 GitHub Actions OIDC Federated Credential (Zero Stored Secrets)

**Portal path:** *Microsoft Entra ID -> App registrations -> New registration (`github-reposphere-deploy`) -> Certificates & secrets -> Federated credentials -> Add credential -> Scenario: "GitHub Actions deploying Azure resources" -> Org: `DISHA7-debug`, Repo: `VCS-Backend`, Entity type: `Branch`, GitHub branch name: `main`*.

**Equivalent `az` CLI:**

```bash
SUBSCRIPTION_ID=$(az account show --query id -o tsv)
TENANT_ID=$(az account show --query tenantId -o tsv)

# 1. Create Entra App + Service Principal
APP_ID=$(az ad app create --display-name "github-reposphere-deploy" --query appId -o tsv)
SP_ID=$(az ad sp create --id "$APP_ID" --query id -o tsv)

# 2. Scope RBAC solely to the RepoSphere Resource Group
az role assignment create \
  --assignee-object-id "$SP_ID" \
  --assignee-principal-type ServicePrincipal \
  --role "Contributor" \
  --scope "/subscriptions/$SUBSCRIPTION_ID/resourceGroups/$AZ_RG"

# 3. Allow ONLY DISHA7-debug/VCS-Backend main branch to exchange GitHub OIDC tokens
az ad app federated-credential create \
  --id "$APP_ID" \
  --parameters "{
    \"name\": \"github-main-deploy\",
    \"issuer\": \"https://token.actions.githubusercontent.com\",
    \"subject\": \"repo:DISHA7-debug/VCS-Backend:ref:refs/heads/main\",
    \"description\": \"Deploy RepoSphere API on main\",
    \"audiences\": [\"api://AzureADTokenExchange\"]
  }"

echo "Store these THREE NON-SECRET identifiers in GitHub Repo Settings -> Actions -> Variables (or Secrets):"
echo "AZURE_CLIENT_ID=$APP_ID"
echo "AZURE_TENANT_ID=$TENANT_ID"
echo "AZURE_SUBSCRIPTION_ID=$SUBSCRIPTION_ID"
```

> **Note:** `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, and `AZURE_SUBSCRIPTION_ID` are non-secret public identifiers (OIDC trusts only signed GitHub JWT claims matching `repo:DISHA7-debug/VCS-Backend:ref:refs/heads/main`). Store them in **GitHub Repository Settings -> Secrets and variables -> Actions** rather than committing them to YAML.

Example deploy step for a future deploy workflow on `main` (after GHCR push):

```yaml
permissions:
  id-token: write
  contents: read

steps:
  - uses: azure/login@v2
    with:
      client-id: ${{ vars.AZURE_CLIENT_ID }}
      tenant-id: ${{ vars.AZURE_TENANT_ID }}
      subscription-id: ${{ vars.AZURE_SUBSCRIPTION_ID }}

  - name: Roll Container App to newly pushed image digest/tag
    run: |
      az containerapp update \
        --name ca-reposphere-api \
        --resource-group rg-reposphere-prod \
        --image "ghcr.io/disha7-debug/vcs-backend:sha-${GITHUB_SHA}"
```

---

## 3. Environment Variable Matrix & Secret Placement

> **Rule:** **Never** commit secrets to git or paste them into chat. Set secrets exclusively inside **Azure Portal -> Container Apps -> `ca-reposphere-api` -> Secrets** (referenced via `secretref:` in env vars), **Vercel Environment Variables**, and **MongoDB Atlas / Email Provider dashboards**.

| Variable | Value / Example | Secret? | Where to Configure | Notes |
| --- | --- | --- | --- | --- |
| `NODE_ENV` | `production` | No | Container App env | Enables HSTS, `Secure` cookies, production env validation |
| `PORT` | `3002` | No | Dockerfile / Container App env | Matches `targetPort: 3002` & `/healthz` check |
| `APP_URL` | `https://<app>.vercel.app` (or `https://app.<domain>`) | No | Container App env | Used in verification/reset links |
| `API_URL` | Same origin as `APP_URL` when proxied, else `https://api.<domain>` | No | Container App env | Logged startup URL |
| `CORS_ORIGINS` | `https://<app>.vercel.app` (never `*`) | No | Container App env | Exact frontend origin(s) |
| `STORAGE_PROVIDER` | `azure` (fallback: `r2` / `s3`) | No | Container App env | Selects `AzureBlobStorageProvider` |
| `AZURE_STORAGE_ACCOUNT_NAME` | `streposphere...` | No | Container App env | Uses Managed Identity via `DefaultAzureCredential` |
| `AZURE_STORAGE_CONTAINER` | `reposphere-blobs` | No | Container App env | Private container (`public-access off`) |
| `AZURE_STORAGE_CONNECTION_STRING` | *(must stay empty/unset)* | — | Never set in prod | Env validator rejects connection strings in `NODE_ENV=production` |
| `AZURE_STORAGE_SAS_TTL_SECONDS` | `300` (max `600`) | No | Container App env | Presigned upload/download SAS expiry |
| `MONGODB_URI` | `mongodb+srv://...` | **Yes** | Container App **Secret** (`mongodb-uri`) | Dedicated least-privilege Atlas user |
| `JWT_ACCESS_SECRET` | 64 hex chars (`openssl rand -hex 32`) | **Yes** | Container App **Secret** (`jwt-access-secret`) | Rotate if compromised |
| `REFRESH_TOKEN_PEPPER` | 64 hex chars (`openssl rand -hex 32`) | **Yes** | Container App **Secret** (`refresh-token-pepper`) | Rotates all active refresh tokens if changed |
| `COOKIE_DOMAIN` | Empty when proxying through Vercel same-origin; `.<domain>` with `app.`/`api.` custom domain | No | Container App env | Keeps `rs_session` readable across subdomains without exposing `rsp_refresh` |
| `TRUST_PROXY` | `2` (through Vercel proxy) / `1` (direct custom domain -> ACA Envoy) | No | Container App env | See §5 for exact hop math |
| `REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS` | `true` | No | Container App env | Prevents spam public repos |
| `SES_FROM` | `no-reply@<domain>` | No | Container App env | Verified sender in AWS SES / SMTP provider |
| `SMTP_URL` | `smtps://...` | **Yes** | Container App **Secret** (`smtp-url`) | AWS SES SMTP creds, Resend, or Brevo |
| `REDIS_URL` | *(omit in Phase 1)* | Optional | Container App **Secret** later | Deferred until multi-replica (`max-replicas > 1`) |

---

## 4. Cost Guardrails for Azure for Students (\$100 Credit, No Card)

Azure for Students converts zero services silently without your action as long as usage stays within quotas, but forgetting a running profile or logging debug output can still exhaust \$100 before graduation.

### Free Allowances We Stay Inside
- **Container Apps Consumption Plan:** First **180,000 vCPU-seconds** (~50 vCPU-hours), **360,000 GiB-seconds** (~100 GiB-hours), and **2,000,000 HTTP requests** per month are **free** per subscription. At `0.25 vCPU` / `0.5 GiB` with scale-to-zero (`min-replicas 0`), portfolio/demo traffic costs **\$0/month**.
- **Log Analytics:** First **5 GB/month** of ingested logs per billing account is **free**; `0.1 GB/day` cap prevents accidental log storms from charging overage.
- **Azure Blob Storage (Hot LRS):** ~\$0.018–\$0.02/GB-month + negligible Class A/B transaction fractions for a demo repo (~< \$0.25/month).
- **MongoDB Atlas `M0` + Vercel Hobby + GitHub Packages Public:** \$0/month.

### What to Explicitly Keep OFF
1. **No Dedicated Workload Profiles (`Consumption` only)** in Container Apps (Dedicated starts at ~\$0.05+/hr minimum per node even idle).
2. **Keep `min-replicas 0`** so idle hours accrue zero vCPU/GiB seconds.
3. **No Azure Container Registry (ACR)** (Basic SKU ~\$5/month — use public **GHCR**).
4. **No Azure Cache for Redis** (Basic C0 ~\$16/month) or **Azure Cosmos DB for MongoDB** (serverless/RU bills add up quickly compared to Atlas `M0` \$0).
5. **No Azure Application Gateway / Front Door** (~\$20–\$35/month minimum base fee).
6. **No Public Static IP / NAT Gateway / Bastion** attached to a VNet unless explicitly required.

### Set Budget Alerts & Read Cost Management
- **Portal:** *Cost Management + Billing -> Select subscription (`Azure for Students`) -> Budgets -> `+ Add`*:
  - Budget amount: **\$20/month** (safe ceiling for \$100 credit).
  - Alert conditions: Forecasted & Actual emails at **50% (\$10)**, **80% (\$16)**, and **100% (\$20)**.
- **CLI budget check:**
  ```bash
  az consumption budget create \
    --budget-name "reposphere-student-guardrail" \
    --amount 20 \
    --time-grain Monthly \
    --category Cost \
    --start-date "$(date -u +%Y-%m-01T00:00:00Z)" \
    --end-date "2027-12-31T23:59:59Z"
  ```
- **Weekly Cost Check (Portal):** *Cost Management + Billing -> Cost analysis -> View: Accumulated costs -> Group by: Service name* and verify only tiny fractions on **Storage** / **Bandwidth** appear (compute should read \$0 under the free grant).

---

## 5. Vercel Proxy Configuration & `TRUST_PROXY` Analysis

### Why Proxy Through Vercel (When Using Default Domains)
Without a custom domain, Vercel hosts the frontend on `https://<app>.vercel.app` while Azure hosts the API on `https://<aca-app>.<region>.azurecontainerapps.io`. Because `vercel.app` and `azurecontainerapps.io` are on the Public Suffix List (different registrable sites), `SameSite=Lax` cookies on the Azure host would fail on some cross-site navigations or require `SameSite=None`, and `rs_session` could not be shared via `COOKIE_DOMAIN`.

Adding a rewrite rule in `VCS-Frontend/vercel.json` keeps all `/api/v1/*` calls **same-origin** (`https://<app>.vercel.app/api/v1/*`):

```json
{
  "rewrites": [
    {
      "source": "/api/v1/:path*",
      "destination": "https://<aca-app>.<region>.azurecontainerapps.io/api/v1/:path*"
    }
  ]
}
```

- With same-origin rewrites:
  - Set `VITE_API_URL=""` (relative `/api/v1`), leave `COOKIE_DOMAIN` empty, keep `connect-src 'self' https://<storage-account>.blob.core.windows.net` in Vercel CSP headers (so direct browser blob reads/writes to Azure SAS URLs work cleanly!).
  - Notice **blobs never pass through Vercel's 4.5 MB payload limit** because `/push/init` and `/blobs/download-urls` return short JSON manifests containing direct **Azure Blob SAS URLs**; the browser and CLI stream large objects straight to/from Azure Blob Storage!

### Exact `TRUST_PROXY` Value

Traffic path with the Vercel rewrite enabled:

```
Client (X) ──▶ Vercel Edge Proxy (adds X) ──▶ Azure Container Apps Envoy (appends Vercel IP) ──▶ Express API
```

1. **Vercel Edge** forwards the real client IP in `X-Forwarded-For: <client_ip>`.
2. **Azure Container Apps Envoy ingress** appends its immediate external peer (`<vercel_egress_ip>`), delivering `X-Forwarded-For: <client_ip>, <vercel_egress_ip>` over the cluster's loopback/sidecar TCP connection to Express.
3. Because **two proxies** sit in front of Express (`Vercel Edge` + `Azure Container Apps Envoy`), set:
   ```env
   TRUST_PROXY=2
   ```
   Express parses the right-most 2 hops and assigns `req.ip = <client_ip>`, ensuring `express-rate-limit` tracks individual visitors instead of throttling all users behind Vercel/Envoy!

> **Direct CLI & Spoofing Caveat:** If the CLI or direct callers hit `https://<aca-app>...azurecontainerapps.io` directly (skipping Vercel), there is only **1 hop** (`ACA Envoy`), so a caller sending a forged `X-Forwarded-For: 1.2.3.4` directly to the `.azurecontainerapps.io` URL could spoof the left entry when `TRUST_PROXY=2`. Mitigate this cleanly in one of two ways:
> - **Option A (No custom domain):** Point the CLI at `https://<app>.vercel.app` too so every request legitimately traverses 2 hops (`TRUST_PROXY=2`), and optionally enforce an `X-Proxy-Secret` / origin check or Container Apps IP restriction if Vercel static egress isn't shared.
> - **Option B (Custom domain recommended once purchased):** Point `app.<domain>` at Vercel and `api.<domain>` at Container Apps directly, set `COOKIE_DOMAIN=.<domain>`, remove the `/api/v1` rewrite, and set **`TRUST_PROXY=1`** (Azure Envoy is the sole proxy, so Envoy overwrites/appends cleanly without spoofable client chains).

---

## 6. Cold Starts (Scale-to-Zero Behavior)

- **Expected latency when scaled to zero:** **~2–5 seconds** on the first HTTP request after idle (Container Apps activates a micro-VM, pulls/warms Node `26.14.0-slim`, and completes TLS/MongoDB `MONGODB_URI` connection). Warm subsequent requests respond in **< 50ms**.
- **Readiness & Health Probes:**
  - `GET /healthz` responds HTTP `200` as soon as Express binds (`port 3002`), avoiding startup probe failure even while Atlas `M0` handshake completes.
  - Set `initialDelaySeconds: 3`, `periodSeconds: 10`, `failureThreshold: 6` on the Container App startup/liveness probe against `/healthz`.
- **Client resilience already built in:**
  - **CLI (`api-client.ts`):** `withRetryBackoff` retries network failures and `5xx`/`429` responses with exponential backoff, absorbing transient scale-up hiccups cleanly.
  - **Frontend:** Auth refresh and TanStack Query automatically show loading skeletons and **Retry** states on slow first loads.
- **When to change `min-replicas 0 -> 1`:** Only during live recruiter demos/interviews where zero latency is preferred over credit conservation (~`0.25 vCPU * 3600s = 900 vCPU-s/hr` at idle rate consumes part of the 180k monthly free grant).

---

## 7. Student Policy & Quota Decision Table (Fallbacks)

| Capability | Azure Target | Student Subscription Risk | Detection Signal | Fallback (Tested & Supported) |
| --- | --- | --- | --- | --- |
| **Object Storage** | Azure Blob Storage (`STORAGE_PROVIDER=azure`) + Managed Identity SAS | Storage SKU / region policy block or Entra RBAC role-assignment permission denied | `RequestDisallowedByPolicy` / `AuthorizationFailed` on `role assignment create` | **Cloudflare R2** (`STORAGE_PROVIDER=r2`, S3-compatible endpoint, 10 GB free/mo, zero egress fees) or **AWS S3** (`STORAGE_PROVIDER=s3`) |
| **API Compute** | Azure Container Apps (`Consumption`, scale-to-zero) | `Microsoft.App` provider registration denied, allowed-region has no ACA, or student vCPU quota = 0 | `SubscriptionNotRegistered` / `SkuNotAvailable` / `QuotaExceeded` on `az containerapp env create` | **Render Web Service** (Docker deploy from GHCR or repo, free tier for testing or \$7/mo Starter non-sleeping; set `TRUST_PROXY=1`) |
| **Container Registry** | Public **GHCR** (`ghcr.io`) | N/A (runs on GitHub, avoids Azure ACR SKU charges) | — | Docker Hub public repo |
| **CI/CD Deploy Auth** | Entra App + Federated OIDC (`azure/login@v2`) | Tenant policy blocks `az ad app create` for student accounts | `Insufficient privileges to complete the operation` in Entra ID | Deploy manually via Azure Portal / CLI from local laptop, or switch compute to **Render** deploy hook / GitHub Action |
| **Transactional Email** | External SMTP (**AWS SES** / Resend / Brevo) | Azure Communication Services email often restricted / requires domain onboarding | Verification/reset email fails to send | **Resend** or **Brevo** free tier SMTP (`SMTP_URL` + `SES_FROM`), verified domain on **AWS SES** |
| **Database** | **MongoDB Atlas `M0`** (\$0/mo) | IP allowlist unavailable from Azure Consumption without NAT Gateway | Atlas connection timeout | Configure Atlas Network Access carefully with dedicated strong DB credentials + TLS SRV (or Render paid static egress later) |

---

## 8. Pre-Cutover Verification Checklist

- [ ] GHCR package `ghcr.io/disha7-debug/vcs-backend` is set to **Public** and latest `main` image passed smoke `/healthz`.
- [ ] Azure Storage Container `reposphere-blobs` shows **Anonymous access: Private** (`az storage container show` returns `publicAccess: null`).
- [ ] `ca-reposphere-api` Identity has **Storage Blob Data Contributor** scoped solely to `streposphere...` (`AZURE_STORAGE_CONNECTION_STRING` is unset).
- [ ] Real push/clone smoke test (CLI `login -> init -> add -> commit -> push -> clone`, byte-identical verification, oversized upload rejection + orphan verification) executed once against the live Container App + real Azure Blob container.
- [ ] \$20 monthly Cost Management budget alert active and verified.
