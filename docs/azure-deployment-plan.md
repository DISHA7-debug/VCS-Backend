# RepoSphere Azure Deployment Plan (Azure for Students)

> **Status:** Feasibility test passed (`Storage Account` + private container + `Container Apps` environment + quickstart app succeeded in your tested region; test resources deleted to preserve student credit). **Nothing is provisioned or deployed by this document**, and **zero secrets live in this repository**.

---

## 1. Confirmed Target Architecture

```
                         Browser / CLI
                               │
                               ▼
       Vercel Edge (Frontend + /api/v1/* same-origin rewrite proxy)
                               │
                               ▼
       Azure Container Apps Envoy Ingress (Consumption, HTTPS, scale-to-zero)
                               │
                               ▼
       RepoSphere API (ghcr.io/disha7-debug/vcs-backend, non-root UID 1000)
          │                                       │
          │ System-Assigned                       │ SRV + TLS
          │ Managed Identity                      ▼
          │ (DefaultAzureCredential)        MongoDB Atlas (M0 Free)
          │                                       ▲
          ▼                                       │ Scheduled Cron (OIDC + Secret)
   Azure Blob Storage (Private, User Delegation SAS <= 600s) ◀── GitHub Actions Orphan Sweep
          ▲
          │ Direct client PUT / GET via SAS URL (objects bypass API & Vercel)
          └──── Browser / CLI
```

- **API Compute:** **Azure Container Apps** (Consumption plan, **`minReplicas: 0`** by default, `maxReplicas: 1`). Public GHCR image from `.github/workflows/docker-ghcr.yml` (avoids Azure Container Registry charges).
- **Object Storage:** **Azure Blob Storage** (`Standard_LRS`, Hot, private container, `STORAGE_PROVIDER=azure`). System-Assigned Managed Identity uses `DefaultAzureCredential` to mint **User Delegation SAS** URLs (`<= 600s`). **Cloudflare R2** (`STORAGE_PROVIDER=r2`) and **MinIO** (`STORAGE_PROVIDER=minio`) remain fully supported drop-in providers.
- **Database:** **MongoDB Atlas `M0`** (TLS SRV, dedicated least-privilege database user).
- **Frontend & Proxy:** **Vercel** hosting the React SPA with a same-origin `/api/v1/:path*` rewrite pointing at the Container Apps FQDN.
- **Transactional Email:** **Brevo** SMTP relay (`SMTP_URL` + `SES_FROM`).
- **Maintenance Worker (Orphan Sweep):** **GitHub Actions scheduled workflow** (`npm run sweep:orphans`) using Azure OIDC + Atlas secret so no always-on worker container consumes credit.

---

## 2. Azure Cloud Shell / Portal Provisioning Commands

Open **Azure Portal -> Cloud Shell (Bash)** (already authenticated to your subscription) and set your tested region and resource names once:

```bash
# Confirm Azure for Students subscription and Container Apps CLI extension
az account show --query "{name:name, id:id, state:state}" -o table
az extension add --name containerapp --upgrade

# Replace <your-tested-region> with the exact region that passed your feasibility test
export AZ_REGION="<your-tested-region>"
export AZ_RG="rg-reposphere-prod"
# Storage account names must be 3-24 lowercase alphanumeric chars and globally unique
export AZ_STORAGE="streposphere<unique>"
export AZ_CONTAINER="reposphere-blobs"
export AZ_LOGS="law-reposphere-prod"
export AZ_ENV="cae-reposphere-prod"
export AZ_APP="ca-reposphere-api"

# Your frontend URLs (update Vercel URL after Vercel deployment if needed)
export APP_ORIGIN="https://<your-frontend>.vercel.app"
```

---

### 2.1 Resource Group, Storage Account, Private Container, and CORS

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

# Direct browser uploads/downloads via SAS require CORS on the Blob service
az storage cors add \
  --services b \
  --methods GET HEAD PUT \
  --origins "$APP_ORIGIN" \
  --allowed-headers "content-type,x-ms-blob-type,x-ms-version" \
  --exposed-headers "content-length,etag,content-type" \
  --max-age 3600 \
  --account-name "$AZ_STORAGE"
```

> **Portal equivalent:** *Storage accounts -> Create (`Standard`, `LRS`, disallow anonymous access) -> Containers -> `+ Container` (`reposphere-blobs`, Anonymous access: **Private**) -> Resource sharing (CORS) -> Blob service*.

---

### 2.2 Minimal Log Analytics & Container Apps Environment

Keep Log Analytics minimal (**`0.1 GB/day` cap**, **30-day retention**, well inside Azure's 5 GB/month free ingestion allowance):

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

### 2.3 Collect & Store Required Secrets (Zero Secrets in Repo)

Before creating the Container App, prepare your four secret values locally (or in a password manager — **never commit them to git or paste them into chat**):

1. **[ACTION REQUIRED — PASTE SECRET] MongoDB Atlas (`M0`) URI (`MONGODB_URI`):**
   - **Where to create:** MongoDB Atlas Dashboard -> *Database -> Build -> `M0` Free -> Database Access -> Add New Database User* (grant `readWrite` solely on the `reposphere` database, strong generated password) -> *Network Access* (for serverless Container Apps without a static outbound NAT IP, start with `0.0.0.0/0` paired with TLS SRV + strong unique credentials; tighten if you add a static NAT gateway later) -> *Connect -> Drivers -> Copy SRV string*.
   - Example shape: `mongodb+srv://<db_user>:<db_password>@<cluster>.mongodb.net/reposphere?retryWrites=true&w=majority`
2. **[ACTION REQUIRED — PASTE SECRET] Brevo SMTP URL (`SMTP_URL`):**
   - **Where to create:** Brevo Dashboard -> *Senders, Domains & IPs -> Senders* (verify your `SES_FROM` sender address/domain) -> *SMTP & API -> SMTP tab* -> copy your **SMTP Login** (usually your Brevo account/login email, URL-encoded if it contains `@` as `%40`) and generate an **SMTP Key**.
   - Target format for Nodemailer (`src/services/mail/MailSender.ts`):
     `smtp://<url-encoded-brevo-login>:<brevo-smtp-key>@smtp-relay.brevo.com:587`
   - Verification sender env var (non-secret): `SES_FROM=<your-verified-sender@domain>`
3. **[ACTION REQUIRED — GENERATE & PASTE SECRET] Auth signing keys (`JWT_ACCESS_SECRET` & `REFRESH_TOKEN_PEPPER`):**
   - Generate two independent 64-char secrets right inside Cloud Shell (or locally):
     ```bash
     openssl rand -hex 32   # JWT_ACCESS_SECRET
     openssl rand -hex 32   # REFRESH_TOKEN_PEPPER
     ```

---

### 2.4 Create Container App, Set Secrets, and Assign Managed Identity Roles

First set your GHCR package to **Public** once `.github/workflows/docker-ghcr.yml` publishes on `main`:
- **GitHub Portal:** *Packages -> `vcs-backend` -> Package settings -> Danger Zone -> Change visibility -> Public*.

Create the Container App with `min-replicas 0`, `max-replicas 1`, and a System-Assigned Managed Identity:

```bash
# Enter secrets interactively in Cloud Shell so values are not stored in shell files
# (Alternatively leave placeholders here and paste them in Azure Portal -> Container App -> Secrets)
read -rs -p "Paste MONGODB_URI: " SECRET_MONGODB_URI; echo
read -rs -p "Paste JWT_ACCESS_SECRET: " SECRET_JWT_ACCESS_SECRET; echo
read -rs -p "Paste REFRESH_TOKEN_PEPPER: " SECRET_REFRESH_TOKEN_PEPPER; echo
read -rs -p "Paste Brevo SMTP_URL: " SECRET_SMTP_URL; echo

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

# Print the Container App FQDN (needed for Vercel proxy rewrite)
ACA_FQDN=$(az containerapp show --name "$AZ_APP" --resource-group "$AZ_RG" --query properties.configuration.ingress.fqdn -o tsv)
echo "Container App URL: https://$ACA_FQDN"
```

> **[ACTION REQUIRED — PASTE SECRET] Updating secrets later in Portal:** *Azure Portal -> `ca-reposphere-api` -> Application -> **Secrets** -> Add / Edit `mongodb-uri`, `jwt-access-secret`, `refresh-token-pepper`, `smtp-url` -> **Environment variables** -> verify each maps via **Reference a secret** (`secretref:...`)*.

#### Managed Identity Role Assignments (User Delegation Key + Blob Data)

`AzureBlobStorageProvider` calls `BlobServiceClient.getUserDelegationKey(...)` (`Microsoft.Storage/storageAccounts/blobServices/generateUserDelegationKey/action`), which is an **account-level** action, plus blob read/write/list/delete operations inside `$AZ_CONTAINER`:

- **`Storage Blob Delegator`**: Grants `generateUserDelegationKey/action` at the **storage account** scope (minimum permission required to request a user delegation key).
- **`Storage Blob Data Contributor`**: Grants object `Put`, `Get`, `Head`, `List`, and `Delete` operations (and **also** includes `generateUserDelegationKey/action` when assigned at the storage account scope; if scoped narrowly to a single container, `Storage Blob Delegator` at the storage account scope is required alongside it).

Assign **both** explicitly at least-privilege scopes (works whether you tighten data scope to the container or account):

```bash
MI_PRINCIPAL_ID=$(az containerapp show \
  --name "$AZ_APP" --resource-group "$AZ_RG" --query identity.principalId -o tsv)

STORAGE_ACCOUNT_SCOPE=$(az storage account show \
  --name "$AZ_STORAGE" --resource-group "$AZ_RG" --query id -o tsv)

CONTAINER_SCOPE="${STORAGE_ACCOUNT_SCOPE}/blobServices/default/containers/${AZ_CONTAINER}"

# 1. Account-level permission to mint User Delegation Keys (no data read/write at other containers)
az role assignment create \
  --assignee-object-id "$MI_PRINCIPAL_ID" \
  --assignee-principal-type ServicePrincipal \
  --role "Storage Blob Delegator" \
  --scope "$STORAGE_ACCOUNT_SCOPE"

# 2. Container-scoped permission for blob upload/stream/head/list/delete
az role assignment create \
  --assignee-object-id "$MI_PRINCIPAL_ID" \
  --assignee-principal-type ServicePrincipal \
  --role "Storage Blob Data Contributor" \
  --scope "$CONTAINER_SCOPE"
```

> **Note:** Azure RBAC propagation can take 1–5 minutes. Once confirmed working in production, you can optionally disable account shared keys entirely (`az storage account update --name "$AZ_STORAGE" --resource-group "$AZ_RG" --allow-shared-key-access false`). Never set `AZURE_STORAGE_CONNECTION_STRING` in production — `src/config/env.ts` rejects connection strings when `NODE_ENV=production`.

---

## 3. GitHub Actions OIDC Federated Credential (Deploy + Scheduled Orphan Sweep)

Zero Azure client secrets are stored in GitHub. Create one Entra ID application + Service Principal with Federated Identity Credentials restricted to `DISHA7-debug/VCS-Backend`:

```bash
SUBSCRIPTION_ID=$(az account show --query id -o tsv)
TENANT_ID=$(az account show --query tenantId -o tsv)

APP_ID=$(az ad app create --display-name "github-reposphere-oidc" --query appId -o tsv)
SP_ID=$(az ad sp create --id "$APP_ID" --query id -o tsv)

# 1. Allow GitHub Actions deploy job to update the Container App image in this Resource Group
az role assignment create \
  --assignee-object-id "$SP_ID" \
  --assignee-principal-type ServicePrincipal \
  --role "Contributor" \
  --scope "/subscriptions/$SUBSCRIPTION_ID/resourceGroups/$AZ_RG"

# 2. Allow GitHub Actions scheduled orphan sweep to list & delete expired blobs via OIDC DefaultAzureCredential (zero storage keys)
az role assignment create \
  --assignee-object-id "$SP_ID" \
  --assignee-principal-type ServicePrincipal \
  --role "Storage Blob Data Contributor" \
  --scope "$CONTAINER_SCOPE"

# 3. Allow pushes on main to authenticate via GitHub OIDC
az ad app federated-credential create \
  --id "$APP_ID" \
  --parameters "{
    \"name\": \"github-main\",
    \"issuer\": \"https://token.actions.githubusercontent.com\",
    \"subject\": \"repo:DISHA7-debug/VCS-Backend:ref:refs/heads/main\",
    \"description\": \"Deploy API and run scheduled orphan sweep from main\",
    \"audiences\": [\"api://AzureADTokenExchange\"]
  }"

echo "Copy these NON-SECRET values to GitHub -> Settings -> Secrets and variables -> Actions -> Variables:"
echo "AZURE_CLIENT_ID=$APP_ID"
echo "AZURE_TENANT_ID=$TENANT_ID"
echo "AZURE_SUBSCRIPTION_ID=$SUBSCRIPTION_ID"
echo "AZURE_RESOURCE_GROUP=$AZ_RG"
echo "AZURE_CONTAINER_APP=$AZ_APP"
echo "AZURE_STORAGE_ACCOUNT_NAME=$AZ_STORAGE"
echo "AZURE_STORAGE_CONTAINER=$AZ_CONTAINER"
```

### GitHub Repository Secrets & Variables to Create

Navigate to **GitHub -> `DISHA7-debug/VCS-Backend` -> Settings -> Secrets and variables -> Actions**:

| Kind | Name | Secret? | Value / Source | Used By |
| --- | --- | --- | --- | --- |
| **Variable** | `AZURE_CLIENT_ID` | No | Output `APP_ID` from OIDC setup above | OIDC Deploy & Orphan Sweep |
| **Variable** | `AZURE_TENANT_ID` | No | Output `TENANT_ID` from OIDC setup above | OIDC Deploy & Orphan Sweep |
| **Variable** | `AZURE_SUBSCRIPTION_ID` | No | Output `SUBSCRIPTION_ID` from OIDC setup above | OIDC Deploy & Orphan Sweep |
| **Variable** | `AZURE_RESOURCE_GROUP` | No | `rg-reposphere-prod` | OIDC Deploy |
| **Variable** | `AZURE_CONTAINER_APP` | No | `ca-reposphere-api` | OIDC Deploy |
| **Variable** | `AZURE_STORAGE_ACCOUNT_NAME` | No | `$AZ_STORAGE` | Scheduled Orphan Sweep |
| **Variable** | `AZURE_STORAGE_CONTAINER` | No | `reposphere-blobs` | Scheduled Orphan Sweep |
| **Secret** | `ORPHAN_SWEEP_MONGODB_URI` | **Yes** | **[ACTION REQUIRED — PASTE SECRET]** Dedicated Atlas SRV URI | Scheduled Orphan Sweep (`npm run sweep:orphans`) |

*(Keep `AZURE_STORAGE_CONNECTION_STRING` unset — `azure/login@v2` logs in the CLI session so `DefaultAzureCredential` picks up OIDC `AzureCliCredential` with zero storage keys.)*

### Reference Workflows (Add Once Cloud Setup Is Complete)

**1. Deploy Container App on `main` push (or after GHCR build):**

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

  - name: Update Container App image tag
    run: |
      az containerapp update \
        --name "${{ vars.AZURE_CONTAINER_APP }}" \
        --resource-group "${{ vars.AZURE_RESOURCE_GROUP }}" \
        --image "ghcr.io/disha7-debug/vcs-backend:sha-${GITHUB_SHA}"
```

**2. Scheduled Orphan Sweep (every 6 hours / daily):**

```yaml
on:
  schedule:
    - cron: "15 */6 * * *"
  workflow_dispatch:

permissions:
  id-token: write
  contents: read

jobs:
  orphan-sweep:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version-file: ".nvmrc"
          cache: "npm"
      - run: npm ci
      - uses: azure/login@v2
        with:
          client-id: ${{ vars.AZURE_CLIENT_ID }}
          tenant-id: ${{ vars.AZURE_TENANT_ID }}
          subscription-id: ${{ vars.AZURE_SUBSCRIPTION_ID }}
      - name: Run orphan blob & expired push session sweep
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

### Vercel Configuration (`VCS-Frontend`)

In `VCS-Frontend/vercel.json`, proxy `/api/v1/:path*` to the Container Apps FQDN printed in §2.4 (or bind it without committing the FQDN if preferred; the ACA FQDN itself is public, not a secret):

```json
{
  "rewrites": [
    {
      "source": "/api/v1/:path*",
      "destination": "https://<ca-reposphere-api>.<region-domain>.azurecontainerapps.io/api/v1/:path*"
    }
  ]
}
```

- **Vercel Project Settings -> Environment Variables:**
  - `VITE_API_URL` = *(leave empty or `/api/v1` so all frontend API requests stay same-origin on `https://<your-frontend>.vercel.app`)*
- **Vercel CSP (`vercel.json` headers):**
  - Keep `connect-src 'self' https://<your-storage-account>.blob.core.windows.net` so browser uploads/downloads can talk directly to Azure Blob SAS URLs without passing files through Vercel's 4.5 MB limit or Container Apps.
- **Container App cookies (`COOKIE_DOMAIN`):**
  - Because browser API calls stay same-origin via Vercel rewrite, leave `COOKIE_DOMAIN` **unset/empty** on the Container App (`rsp_refresh` stays host-only to the same Vercel site, and `rs_session` works cleanly on `SameSite=Lax`).

### Exact `TRUST_PROXY` Value

```
Client (X) ──▶ Vercel Edge Proxy ──▶ Azure Container Apps Envoy ──▶ Express API
```

- Vercel puts `<client_ip>` in `X-Forwarded-For`; Azure Container Apps Envoy appends Vercel's peer IP -> `X-Forwarded-For: <client_ip>, <vercel_ip>`.
- **2 proxies** sit in front of Express -> set **`TRUST_PROXY=2`** on the Container App.
- Point both the frontend **and** the CLI (`reposphere login --api https://<your-frontend>.vercel.app`) at the Vercel URL so every caller traverses the exact same 2-hop chain cleanly (and remember blobs transfer directly to Azure Blob SAS URLs, never through Vercel!). If you later add a custom domain (`app.<domain>` + `api.<domain>`) and remove the Vercel rewrite, switch `TRUST_PROXY=1` and set `COOKIE_DOMAIN=.<domain>`.

---

## 5. Cold-Start Handling

- With `minReplicas: 0`, first traffic after ~5–15 minutes of inactivity incurs a **~2–5 second** cold start (Container App replica activation + Node startup + MongoDB Atlas `M0` SRV connection).
- **`/healthz` non-blocking bind:** `src/server.ts` serves `GET /healthz` -> `200 {"status":"ok"}` on port `3002` immediately while MongoDB connects, avoiding probe restart loops.
- **CLI resilience:** `cli/src/api-client.ts` wraps API and SAS transfers in `withRetryBackoff`, transparently absorbing slow first wakes or transient `502`/`503` gateway responses during scale-from-zero.
- **Frontend resilience:** TanStack Query retries and explicit **Retry** states cover slow cold wakes gracefully without logging users out.
- **When to toggle `minReplicas: 1` temporarily:** Only right before a live interview or demo (`az containerapp update --name "$AZ_APP" --resource-group "$AZ_RG" --min-replicas 1`), and **scale back to `0` immediately afterwards** (`--min-replicas 0`).

---

## 6. Cost Guardrails (\$100 Student Credit)

### Monthly Free Grants (Consumption Plan + Log Analytics)
- **Container Apps:** First **180,000 vCPU-seconds**, **360,000 GiB-seconds**, and **2,000,000 HTTP requests** per month are **\$0**.
- **Log Analytics:** First **5 GB/month** ingested per billing account is **\$0**.
- At `minReplicas: 0`, idle periods accrue **\$0.00/month** in compute and memory.

### What Costs Credit When `minReplicas = 1`
When you set `minReplicas = 1` (`0.25 vCPU`, `0.5 GiB`) for 24×7 warm standby across a 30-day month (`2,592,000` seconds):
1. **vCPU (Idle vs Active):**
   - Azure bills idle warm replicas at **\$0.000003 / vCPU-second** (switching to **\$0.000024 / vCPU-second** — 8× higher — whenever active thresholds trigger: `> 0.01` cores or `> 1,000 B/s` traffic).
   - `0.25 * 2,592,000 = 648,000 vCPU-seconds` total. Subtracting the `180,000` monthly free grant leaves `468,000` billable idle vCPU-s ≈ **\$1.40/month** (or up to **\$11.23/month** if kept busy in active tier!).
2. **Memory (Flat Rate Always Charged Above Free Grant):**
   - Memory is billed at **\$0.000003 / GiB-second** continuously whether idle or active.
   - `0.5 * 2,592,000 = 1,296,000 GiB-seconds` total. Subtracting the `360,000` monthly free grant leaves `936,000` billable GiB-s ≈ **\$2.81/month**.
3. **Total continuous `minReplicas = 1` cost (`0.25 vCPU / 0.5 GiB`):** **~\$4.21/month idle** (and ~\$10+/month at `0.5 vCPU / 1.0 GiB` or with background activity). Keep `minReplicas: 0` except during live demos!

### Keep Explicitly OFF
- **Azure Container Registry** (~\$5/mo Basic -> use public GHCR)
- **Dedicated Workload Profiles** on Container Apps (Consumption plan only)
- **Azure Cache for Redis** (~\$16+/mo -> keep deferred until multi-replica Phase 4)
- **Azure Cosmos DB for MongoDB** (use Atlas `M0` \$0/mo)
- **Azure Front Door / Application Gateway / NAT Gateway**

### Budget Alert & How to Read Cost Management

```bash
az consumption budget create \
  --budget-name "reposphere-student-guardrail" \
  --amount 20 \
  --time-grain Monthly \
  --category Cost \
  --start-date "$(date -u +%Y-%m-01T00:00:00Z)" \
  --end-date "2027-12-31T23:59:59Z"
```

- **Portal Cost Check:** *Azure Portal -> Cost Management + Billing -> Select `Azure for Students` -> Budgets (verify \$10 / \$16 / \$20 email thresholds)* and *Cost analysis -> View: Accumulated costs -> Group by: Service name*. Healthy steady state should show \$0 for Container Apps & Log Analytics and pennies (`< \$0.25/mo`) for Blob Storage LRS.

---

## 7. Post-Deploy End-to-End Smoke Test (`CLI push -> clone -> diff -qr`)

Run this locally from your terminal against the live deployed URLs (first wait through the cold start if scaled to zero):

```bash
export LIVE_API="https://<your-frontend>.vercel.app"

# 1. API liveness
curl -sf "$LIVE_API/api/v1/auth/me" -i | head -n 5   # Expect 401 UNAUTHORIZED (or hit ACA /healthz directly -> 200 ok)
curl -sf "https://$ACA_FQDN/healthz"                # {"status":"ok"}

# 2. Register or sign in on $LIVE_API, verify email via Brevo inbox link,
#    create repo "smoke-azure" in UI, and mint a Personal Access Token (repo:read, repo:write) in Settings.

# 3. Run real CLI push -> fresh clone -> byte-identical diff check
SMOKE_DIR=$(mktemp -d)
mkdir -p "$SMOKE_DIR/src" "$SMOKE_DIR/src/nested"
printf "hello azure blob sas\n" > "$SMOKE_DIR/src/README.md"
printf '{"smoke":true}\n' > "$SMOKE_DIR/src/nested/data.json"

# Build the CLI from this repository first (package is not published to npm yet)
npm -w @reposphere/core run build && npm -w @disha7-debug/reposphere run build
export REPOSPHERE_CLI="node $(pwd)/cli/dist/cli.js"

cd "$SMOKE_DIR/src"
$REPOSPHERE_CLI login --api "$LIVE_API" --token-stdin <<< "<PASTE_YOUR_PAT_ONCE>"
$REPOSPHERE_CLI init --remote "$LIVE_API/<your-username>/smoke-azure" --branch main
$REPOSPHERE_CLI add .
$REPOSPHERE_CLI commit -m "smoke test push to Azure Blob Storage"
$REPOSPHERE_CLI push main

# 4. Clone into a completely separate clean directory and compare byte-for-byte
$REPOSPHERE_CLI clone "$LIVE_API/<your-username>/smoke-azure" "$SMOKE_DIR/cloned"
diff -qr -x .reposphere "$SMOKE_DIR/src" "$SMOKE_DIR/cloned"
echo "Exit status $?: zero differences!"

# 5. Clean up local temp working copy (delete smoke-azure in UI afterwards if desired)
rm -rf "$SMOKE_DIR"
```

- **Verify in Azure Portal:** Inspect `$AZ_STORAGE -> Containers -> reposphere-blobs` -> confirm blobs exist under `repos/<repoId>/objects/<sha256>` and unauthenticated direct URL access fails (`403`/`404`).

---

## 8. Provider Fallbacks (If Policies or Quotas Change Later)

| Layer | Active Target | Supported Fallback |
| --- | --- | --- |
| **Object Storage** | Azure Blob Storage (`STORAGE_PROVIDER=azure`) | **Cloudflare R2** (`STORAGE_PROVIDER=r2`), **AWS S3** (`STORAGE_PROVIDER=s3`), or **MinIO** (`STORAGE_PROVIDER=minio`) — single env switch behind `StorageProvider` |
| **API Compute** | Azure Container Apps Consumption (`TRUST_PROXY=2` via Vercel proxy) | **Render Web Service** (`TRUST_PROXY=1`, same Docker image / `npm run start`) |
| **Email** | **Brevo** SMTP (`SMTP_URL` + `SES_FROM`) | **Resend** SMTP or **AWS SES** SMTP (no code change needed) |
