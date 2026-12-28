export interface OpenApiDocument {
  openapi: string;
  info: {
    title: string;
    version: string;
    description: string;
  };
  servers: Array<{ url: string; description: string }>;
  components: {
    securitySchemes: Record<string, unknown>;
    schemas: Record<string, unknown>;
  };
  paths: Record<string, unknown>;
}

export function buildOpenApiSpec(serverUrl = "/"): OpenApiDocument {
  return {
    openapi: "3.0.3",
    info: {
      title: "RepoSphere API",
      version: "1.0.0",
      description:
        "Content-addressed Git-style version control platform API supporting SHA-256 object deduplication, presigned object storage transfers (S3 / Cloudflare R2 / Azure Blob / MinIO), atomic CAS branch updates, issues, pull requests, search, and real-time notifications.",
    },
    servers: [{ url: serverUrl, description: "Active API Server" }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "JWT",
          description: "Short-lived JWT access token or repo-scoped PAT (`rsp_...`).",
        },
        refreshCookie: {
          type: "apiKey",
          in: "cookie",
          name: "rsp_refresh",
          description: "HttpOnly rotating refresh token scoped to `/api/v1/auth`.",
        },
      },
      schemas: {
        ApiError: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message", "requestId"],
              properties: {
                code: { type: "string", example: "VALIDATION_ERROR" },
                message: { type: "string" },
                requestId: { type: "string" },
                details: { type: "array", items: { type: "object" } },
              },
            },
          },
        },
        Repository: {
          type: "object",
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            description: { type: "string" },
            visibility: { type: "string", enum: ["public", "private"] },
            defaultBranch: { type: "string" },
            starCount: { type: "integer" },
            openIssueCount: { type: "integer" },
            sizeBytes: { type: "integer" },
            pushedAt: { type: "string", format: "date-time", nullable: true },
          },
        },
        PullRequest: {
          type: "object",
          properties: {
            id: { type: "string" },
            number: { type: "integer" },
            title: { type: "string" },
            body: { type: "string" },
            sourceBranch: { type: "string" },
            targetBranch: { type: "string" },
            state: { type: "string", enum: ["open", "closed", "merged"] },
            mergedAt: { type: "string", format: "date-time", nullable: true },
          },
        },
      },
    },
    paths: {
      "/healthz": {
        get: {
          tags: ["Observability"],
          summary: "Liveness probe",
          responses: { "200": { description: "Process is alive" } },
        },
      },
      "/readyz": {
        get: {
          tags: ["Observability"],
          summary: "Readiness probe (MongoDB, Object Storage, optional Redis)",
          responses: {
            "200": { description: "All required backing services ready" },
            "503": { description: "One or more required dependencies degraded" },
          },
        },
      },
      "/metrics": {
        get: {
          tags: ["Observability"],
          summary: "Prometheus exposition metrics",
          responses: { "200": { description: "OpenMetrics text output" } },
        },
      },
      "/api/v1/auth/register": {
        post: {
          tags: ["Auth"],
          summary: "Register account and send verification link",
          responses: { "201": { description: "Account created" } },
        },
      },
      "/api/v1/auth/login": {
        post: {
          tags: ["Auth"],
          summary:
            "Authenticate with credentials; issues JWT access token + HttpOnly refresh cookie",
          responses: { "200": { description: "Authenticated" } },
        },
      },
      "/api/v1/auth/refresh": {
        post: {
          tags: ["Auth"],
          summary: "Rotate refresh token cookie inside race tolerance window",
          security: [{ refreshCookie: [] }],
          responses: { "200": { description: "Fresh access token & rotated cookie" } },
        },
      },
      "/api/v1/auth/logout": {
        post: {
          tags: ["Auth"],
          summary: "Revoke current refresh token family",
          responses: { "200": { description: "Signed out" } },
        },
      },
      "/api/v1/me": {
        get: {
          tags: ["Users"],
          summary: "Get current authenticated user and storage quota",
          security: [{ bearerAuth: [] }],
          responses: { "200": { description: "Current user DTO & quotas" } },
        },
        patch: {
          tags: ["Users"],
          summary: "Update current user profile (bio, HTTPS avatarUrl)",
          security: [{ bearerAuth: [] }],
          responses: { "200": { description: "Updated user" } },
        },
      },
      "/api/v1/me/tokens": {
        get: {
          tags: ["Tokens"],
          summary: "List personal access tokens (`rsp_...` prefix only)",
          security: [{ bearerAuth: [] }],
          responses: { "200": { description: "Active PAT metadata list" } },
        },
        post: {
          tags: ["Tokens"],
          summary: "Create a personal access token (plaintext returned once)",
          security: [{ bearerAuth: [] }],
          responses: { "201": { description: "Token created" } },
        },
      },
      "/api/v1/users/{username}/follow": {
        get: {
          tags: ["Social"],
          summary: "Get follow state",
          responses: { "200": { description: "Follow state" } },
        },
        put: {
          tags: ["Social"],
          summary: "Follow user (idempotent)",
          security: [{ bearerAuth: [] }],
          responses: { "200": { description: "Follow state updated" } },
        },
        delete: {
          tags: ["Social"],
          summary: "Unfollow user (idempotent)",
          security: [{ bearerAuth: [] }],
          responses: { "200": { description: "Follow state updated" } },
        },
      },
      "/api/v1/repos": {
        get: {
          tags: ["Repositories"],
          summary: "List public repositories with cursor pagination",
          responses: { "200": { description: "Repository page" } },
        },
        post: {
          tags: ["Repositories"],
          summary: "Create repository",
          security: [{ bearerAuth: [] }],
          responses: { "201": { description: "Repository created" } },
        },
      },
      "/api/v1/repos/{owner}/{name}": {
        get: {
          tags: ["Repositories"],
          summary: "Get repository metadata (private repos return 404 to non-members)",
          responses: { "200": { description: "Repository DTO" } },
        },
        patch: {
          tags: ["Repositories"],
          summary: "Update repository settings",
          security: [{ bearerAuth: [] }],
          responses: { "200": { description: "Updated repository" } },
        },
        delete: {
          tags: ["Repositories"],
          summary: "Delete repository and reclaim object storage & quota",
          security: [{ bearerAuth: [] }],
          responses: { "204": { description: "Deleted" } },
        },
      },
      "/api/v1/repos/{owner}/{name}/push/init": {
        post: {
          tags: ["VCS Transfers"],
          summary: "Initiate two-phase push and receive presigned upload URLs for missing blobs",
          security: [{ bearerAuth: [] }],
          responses: { "200": { description: "Upload instructions & sessionId" } },
        },
      },
      "/api/v1/repos/{owner}/{name}/push/finalize": {
        post: {
          tags: ["VCS Transfers"],
          summary:
            "Verify uploaded blobs (SHA-256 + size), write commits, and CAS-update branch head",
          security: [{ bearerAuth: [] }],
          responses: { "200": { description: "Branch updated" } },
        },
      },
      "/api/v1/repos/{owner}/{name}/commits/{hash}": {
        get: {
          tags: ["VCS Read"],
          summary: "Fetch commit metadata and diff against parent",
          responses: { "200": { description: "Commit detail" } },
        },
      },
      "/api/v1/repos/{owner}/{name}/star": {
        get: {
          tags: ["Social"],
          summary: "Get star state",
          responses: { "200": { description: "Starred state" } },
        },
        put: {
          tags: ["Social"],
          summary: "Star repository",
          security: [{ bearerAuth: [] }],
          responses: { "200": { description: "Starred state" } },
        },
        delete: {
          tags: ["Social"],
          summary: "Unstar repository",
          security: [{ bearerAuth: [] }],
          responses: { "200": { description: "Starred state" } },
        },
      },
      "/api/v1/repos/{owner}/{name}/issues": {
        get: {
          tags: ["Issues"],
          summary: "List repository issues",
          responses: { "200": { description: "Issue list" } },
        },
        post: {
          tags: ["Issues"],
          summary: "Open issue",
          security: [{ bearerAuth: [] }],
          responses: { "201": { description: "Issue opened" } },
        },
      },
      "/api/v1/repos/{owner}/{name}/issues/{number}/comments": {
        get: {
          tags: ["Issues"],
          summary: "List comments on an issue",
          responses: { "200": { description: "Comment list" } },
        },
        post: {
          tags: ["Issues"],
          summary: "Post comment on an issue",
          security: [{ bearerAuth: [] }],
          responses: { "201": { description: "Comment created" } },
        },
      },
      "/api/v1/repos/{owner}/{name}/pulls": {
        get: {
          tags: ["Pull Requests"],
          summary: "List repository pull requests",
          responses: { "200": { description: "Pull request list" } },
        },
        post: {
          tags: ["Pull Requests"],
          summary: "Open pull request between source and target branches",
          security: [{ bearerAuth: [] }],
          responses: { "201": { description: "Pull request opened" } },
        },
      },
      "/api/v1/repos/{owner}/{name}/pulls/{number}/merge": {
        post: {
          tags: ["Pull Requests"],
          summary: "Perform atomic fast-forward merge for an open pull request",
          security: [{ bearerAuth: [] }],
          responses: {
            "200": { description: "Fast-forward merge complete" },
            "409": { description: "NON_FAST_FORWARD or invalid PR state" },
          },
        },
      },
      "/api/v1/search": {
        get: {
          tags: ["Search"],
          summary: "Search public repositories and developer profiles",
          responses: { "200": { description: "Grouped search results" } },
        },
      },
      "/api/v1/notifications": {
        get: {
          tags: ["Notifications"],
          summary: "List user notifications and unread badge count",
          security: [{ bearerAuth: [] }],
          responses: { "200": { description: "Notifications list" } },
        },
      },
    },
  };
}
