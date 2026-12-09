const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const { parseEnv } = require("../config/env");

const VALID_BASE_ENV = {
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

describe("config/env", () => {
  it("parses valid environment variables and coerces types", () => {
    const parsed = parseEnv(VALID_BASE_ENV);
    assert.equal(parsed.PORT, 3002);
    assert.equal(parsed.REFRESH_TOKEN_TTL_DAYS, 30);
    assert.equal(parsed.COOKIE_DOMAIN, undefined);
    assert.equal(parsed.GITHUB_CLIENT_ID, undefined);
    assert.equal(parsed.S3_BUCKET, "reposphere-local");
  });

  it("rejects missing required variables", () => {
    assert.throws(
      () => parseEnv({}),
      /Invalid environment configuration/
    );
  });

  it("rejects short JWT_ACCESS_SECRET without leaking the secret value", () => {
    const shortSecret = "too-short-secret-value";
    assert.throws(
      () => parseEnv({ ...VALID_BASE_ENV, JWT_ACCESS_SECRET: shortSecret }),
      (err) => {
        assert.match(err.message, /JWT_ACCESS_SECRET/);
        assert.ok(!err.message.includes(shortSecret));
        return true;
      }
    );
  });

  it("rejects invalid MONGODB_URI scheme", () => {
    assert.throws(
      () => parseEnv({ ...VALID_BASE_ENV, MONGODB_URI: "http://localhost:27017" }),
      /MONGODB_URI/
    );
  });

  it("refuses to start server when required env is missing", () => {
    const rootDir = path.resolve(__dirname, "..");
    const res = spawnSync(process.execPath, ["index.js", "start"], {
      cwd: rootDir,
      env: { PATH: process.env.PATH, NODE_ENV: "test" },
      encoding: "utf8",
      timeout: 5000,
    });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /Invalid environment configuration/);
  });
});
