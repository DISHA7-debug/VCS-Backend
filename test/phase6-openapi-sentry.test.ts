import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app";
import { captureApiException, initSentry, isSentryInitialized } from "../src/observability/sentry";
import { buildOpenApiSpec } from "../src/openapi/spec";

describe("Phase 6: OpenAPI documentation and optional Sentry observability", () => {
  it("serves OpenAPI 3.0 JSON and interactive Swagger UI at /docs with docs-specific CSP", async () => {
    const app = createApp();
    const specRes = await request(app).get("/docs/openapi.json");
    expect(specRes.status).toBe(200);
    expect(specRes.body.openapi).toBe("3.0.3");
    expect(specRes.body.info.title).toBe("RepoSphere API");
    expect(specRes.body.paths["/api/v1/auth/login"]).toBeDefined();
    expect(specRes.body.paths["/api/v1/repos/{owner}/{name}/pulls/{number}/merge"]).toBeDefined();

    const uiRes = await request(app).get("/docs/");
    expect(uiRes.status).toBe(200);
    expect(uiRes.text).toContain("RepoSphere API Documentation");
    expect(uiRes.headers["content-security-policy"]).toContain("script-src 'self'");
  });

  it("keeps API security CSP strict outside /docs and keeps Sentry safely disabled when SENTRY_DSN is unset", async () => {
    const app = createApp();
    const healthRes = await request(app).get("/healthz");
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers["content-security-policy"]).toContain("default-src 'none'");

    const spec = buildOpenApiSpec();
    expect(Object.keys(spec.paths).length).toBeGreaterThanOrEqual(15);

    expect(initSentry()).toBe(false);
    expect(isSentryInitialized()).toBe(false);
    expect(() => captureApiException(new Error("test"))).not.toThrow();
  });
});
