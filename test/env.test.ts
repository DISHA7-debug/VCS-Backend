import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { getTrustProxySetting, parseEnv, shouldAutoIndexDatabase } from "../src/config/env";

const VALID_BASE_ENV: Record<string, string> = {
  NODE_ENV: "development",
  PORT: "3002",
  MONGODB_URI: "mongodb://localhost:27017/reposphere",
  JWT_ACCESS_SECRET: "a".repeat(32),
  REFRESH_TOKEN_PEPPER: "b".repeat(32),
  ACCESS_TOKEN_TTL: "15m",
  REFRESH_TOKEN_TTL_DAYS: "30",
  CORS_ORIGINS: "http://localhost:5173",
  COOKIE_DOMAIN: "",
  S3_BUCKET: "reposphere-local",
  S3_REGION: "us-east-1",
  S3_ENDPOINT: "http://localhost:9000",
  AWS_ACCESS_KEY_ID: "minioadmin",
  AWS_SECRET_ACCESS_KEY: "minioadmin",
  REDIS_URL: "redis://localhost:6379",
  SES_FROM: "no-reply@reposphere.local",
  SMTP_URL: "smtp://localhost:1025",
  GITHUB_CLIENT_ID: "",
  GITHUB_CLIENT_SECRET: "",
  APP_URL: "http://localhost:5173",
  API_URL: "http://localhost:3002",
};

describe("src/config/env", () => {
  it("parses valid environment variables and coerces types", () => {
    const parsed = parseEnv(VALID_BASE_ENV);
    expect(parsed.PORT).toBe(3002);
    expect(parsed.REFRESH_TOKEN_TTL_DAYS).toBe(30);
    expect(parsed.COOKIE_DOMAIN).toBeUndefined();
    expect(parsed.TRUST_PROXY).toBe(false);
    expect(parsed.GITHUB_CLIENT_ID).toBeUndefined();
    expect(parsed.S3_BUCKET).toBe("reposphere-local");
    expect(parsed.STORAGE_PROVIDER).toBe("minio");
  });

  it("validates STORAGE_PROVIDER=minio|s3|r2|azure conditional requirements", () => {
    // s3 requires S3_BUCKET & S3_REGION without S3_ENDPOINT
    const s3Parsed = parseEnv({
      ...VALID_BASE_ENV,
      STORAGE_PROVIDER: "s3",
      S3_ENDPOINT: "",
    });
    expect(s3Parsed.STORAGE_PROVIDER).toBe("s3");

    // r2 requires S3_ENDPOINT and access keys
    const r2Parsed = parseEnv({
      ...VALID_BASE_ENV,
      STORAGE_PROVIDER: "r2",
      S3_REGION: "auto",
      S3_ENDPOINT: "https://account123.r2.cloudflarestorage.com",
    });
    expect(r2Parsed.STORAGE_PROVIDER).toBe("r2");

    expect(() => parseEnv({ ...VALID_BASE_ENV, STORAGE_PROVIDER: "r2", S3_ENDPOINT: "" })).toThrow(
      /S3_ENDPOINT/
    );

    // azure rejects connection string in production and requires Managed Identity account + container
    const azureDev = parseEnv({
      ...VALID_BASE_ENV,
      STORAGE_PROVIDER: "azure",
      AZURE_STORAGE_CONTAINER: "reposphere-local",
      AZURE_STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true",
      S3_BUCKET: "",
      S3_ENDPOINT: "",
    });
    expect(azureDev.STORAGE_PROVIDER).toBe("azure");

    const azureProd = parseEnv({
      ...VALID_BASE_ENV,
      NODE_ENV: "production",
      STORAGE_PROVIDER: "azure",
      AZURE_STORAGE_ACCOUNT_NAME: "reposphereprod",
      AZURE_STORAGE_CONTAINER: "reposphere-blobs",
      S3_BUCKET: "",
      S3_ENDPOINT: "",
    });
    expect(azureProd.STORAGE_PROVIDER).toBe("azure");

    expect(() =>
      parseEnv({
        ...VALID_BASE_ENV,
        NODE_ENV: "production",
        STORAGE_PROVIDER: "azure",
        AZURE_STORAGE_ACCOUNT_NAME: "reposphereprod",
        AZURE_STORAGE_CONTAINER: "reposphere-blobs",
        AZURE_STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true",
      })
    ).toThrow(/AZURE_STORAGE_CONNECTION_STRING/);

    expect(() => parseEnv({ ...VALID_BASE_ENV, STORAGE_PROVIDER: "gcs" })).toThrow(
      /STORAGE_PROVIDER/
    );
  });

  it("parses TRUST_PROXY defaults, hop counts, and named subnets while rejecting permissive true", () => {
    expect(parseEnv({ ...VALID_BASE_ENV, TRUST_PROXY: "false" }).TRUST_PROXY).toBe(false);
    expect(parseEnv({ ...VALID_BASE_ENV, TRUST_PROXY: "1" }).TRUST_PROXY).toBe(1);
    expect(parseEnv({ ...VALID_BASE_ENV, TRUST_PROXY: "2" }).TRUST_PROXY).toBe(2);
    expect(parseEnv({ ...VALID_BASE_ENV, TRUST_PROXY: "loopback" }).TRUST_PROXY).toBe("loopback");
    expect(getTrustProxySetting(undefined)).toBe(false);
    expect(getTrustProxySetting("1")).toBe(1);

    expect(() => parseEnv({ ...VALID_BASE_ENV, TRUST_PROXY: "true" })).toThrow(/TRUST_PROXY/);
    expect(() => parseEnv({ ...VALID_BASE_ENV, TRUST_PROXY: "invalid" })).toThrow(/TRUST_PROXY/);
  });

  it("rejects missing required variables", () => {
    expect(() => parseEnv({})).toThrow(/Invalid environment configuration/);
  });

  it("rejects short JWT_ACCESS_SECRET without leaking the secret value", () => {
    const shortSecret = "too-short-secret-value";
    let caught: Error | undefined;
    try {
      parseEnv({ ...VALID_BASE_ENV, JWT_ACCESS_SECRET: shortSecret });
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeDefined();
    expect(caught?.message).toMatch(/JWT_ACCESS_SECRET/);
    expect(caught?.message.includes(shortSecret)).toBe(false);
  });

  it("rejects invalid MONGODB_URI scheme", () => {
    expect(() => parseEnv({ ...VALID_BASE_ENV, MONGODB_URI: "http://localhost:27017" })).toThrow(
      /MONGODB_URI/
    );
  });

  it("allows optional REDIS_URL and resolves MONGO_AUTO_INDEX safely", () => {
    const withoutRedis = parseEnv({ ...VALID_BASE_ENV, REDIS_URL: "" });
    expect(withoutRedis.REDIS_URL).toBeUndefined();
    expect(shouldAutoIndexDatabase({ NODE_ENV: "development" })).toBe(true);
    expect(shouldAutoIndexDatabase({ NODE_ENV: "production" })).toBe(false);
    expect(shouldAutoIndexDatabase({ NODE_ENV: "production", MONGO_AUTO_INDEX: "true" })).toBe(
      true
    );
  });

  it("refuses to start server when required env is missing", () => {
    const rootDir = process.cwd();
    const tsxBin = path.join(rootDir, "node_modules", ".bin", "tsx");
    const res = spawnSync(tsxBin, ["src/server.ts"], {
      cwd: rootDir,
      env: { PATH: process.env.PATH, NODE_ENV: "test" },
      encoding: "utf8",
      timeout: 5000,
    });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/Invalid environment configuration/);
  });
});
