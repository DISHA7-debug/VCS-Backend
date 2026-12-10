import { z } from "zod";

const emptyToUndefined = (val: unknown): unknown =>
  typeof val === "string" && val.trim() === "" ? undefined : val;

const optionalString = () => z.preprocess(emptyToUndefined, z.string().min(1).optional());
const optionalUrl = () => z.preprocess(emptyToUndefined, z.string().url().optional());

export const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3002),

  MONGODB_URI: z
    .string({ error: "MONGODB_URI is required" })
    .min(1, "MONGODB_URI is required")
    .refine(
      (v) => v.startsWith("mongodb://") || v.startsWith("mongodb+srv://"),
      "MONGODB_URI must start with mongodb:// or mongodb+srv://"
    ),

  JWT_ACCESS_SECRET: z
    .string({ error: "JWT_ACCESS_SECRET is required" })
    .min(32, "JWT_ACCESS_SECRET must be at least 32 characters"),
  REFRESH_TOKEN_PEPPER: z
    .string({ error: "REFRESH_TOKEN_PEPPER is required" })
    .min(32, "REFRESH_TOKEN_PEPPER must be at least 32 characters"),
  ACCESS_TOKEN_TTL: z.string().min(1).default("15m"),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  REFRESH_RACE_WINDOW_MS: z.coerce.number().int().min(0).max(60_000).default(10_000),

  CORS_ORIGINS: z.string().min(1).default("http://localhost:5173"),
  COOKIE_DOMAIN: optionalString(),
  TRUST_PROXY: z
    .unknown()
    .default("false")
    .transform((val, ctx) => {
      const parsed = parseTrustProxyValue(val);
      if (!parsed.ok) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: parsed.message,
        });
        return z.NEVER;
      }
      return parsed.value;
    }),

  S3_BUCKET: z.string({ error: "S3_BUCKET is required" }).min(1, "S3_BUCKET is required"),
  S3_REGION: z.string({ error: "S3_REGION is required" }).min(1, "S3_REGION is required"),
  S3_ENDPOINT: optionalUrl(),
  AWS_ACCESS_KEY_ID: optionalString(),
  AWS_SECRET_ACCESS_KEY: optionalString(),

  REDIS_URL: z.string().min(1).default("redis://localhost:6379"),

  SES_FROM: z.string().email().default("no-reply@reposphere.local"),
  SMTP_URL: optionalString(),

  GITHUB_CLIENT_ID: optionalString(),
  GITHUB_CLIENT_SECRET: optionalString(),

  APP_URL: z.string().url().default("http://localhost:5173"),
  API_URL: z.string().url().default("http://localhost:3002"),

  REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS: z.preprocess((val) => {
    if (val === "true" || val === true) return true;
    if (val === "false" || val === false) return false;
    return undefined;
  }, z.boolean().default(true)),

  REPO_QUOTA_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(100 * 1024 * 1024),
  USER_QUOTA_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(500 * 1024 * 1024),
});

export type Env = z.infer<typeof envSchema>;
export type TrustProxySetting = boolean | number | string;

const TRUST_PROXY_NAMED_SUBNETS = new Set(["loopback", "linklocal", "uniquelocal"]);

function parseTrustProxyValue(
  raw: unknown
): { ok: true; value: TrustProxySetting } | { ok: false; message: string } {
  if (raw === undefined || raw === null || raw === false) {
    return { ok: true, value: false };
  }

  if (typeof raw === "number") {
    if (raw === 0) return { ok: true, value: false };
    if (Number.isInteger(raw) && raw >= 1 && raw <= 10) {
      return { ok: true, value: raw };
    }
    return {
      ok: false,
      message: 'TRUST_PROXY must be "false", a hop count (1-10), or loopback/linklocal/uniquelocal',
    };
  }

  if (typeof raw !== "string") {
    return {
      ok: false,
      message: 'TRUST_PROXY must be "false", a hop count (1-10), or loopback/linklocal/uniquelocal',
    };
  }

  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (trimmed === "" || lower === "false" || lower === "0") {
    return { ok: true, value: false };
  }

  if (lower === "true") {
    return {
      ok: false,
      message:
        'TRUST_PROXY cannot be "true" (unbounded proxy trust); set a hop count like "1" (Render / AWS ALB) or "loopback"',
    };
  }

  if (/^[1-9]\d*$/.test(trimmed)) {
    const hops = Number(trimmed);
    if (hops >= 1 && hops <= 10) {
      return { ok: true, value: hops };
    }
  }

  if (TRUST_PROXY_NAMED_SUBNETS.has(lower)) {
    return { ok: true, value: lower };
  }

  return {
    ok: false,
    message: 'TRUST_PROXY must be "false", a hop count (1-10), or loopback/linklocal/uniquelocal',
  };
}

export const DEFAULT_REPO_QUOTA_BYTES = 100 * 1024 * 1024;
export const DEFAULT_USER_QUOTA_BYTES = 500 * 1024 * 1024;
export const DEFAULT_REFRESH_RACE_WINDOW_MS = 10_000;

export function getTrustProxySetting(
  raw: string | undefined = process.env.TRUST_PROXY
): TrustProxySetting {
  const parsed = parseTrustProxyValue(raw);
  return parsed.ok ? parsed.value : false;
}

export function getRefreshRaceWindowMs(): number {
  const raw = process.env.REFRESH_RACE_WINDOW_MS;
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_REFRESH_RACE_WINDOW_MS;
  }
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 60_000
    ? parsed
    : DEFAULT_REFRESH_RACE_WINDOW_MS;
}

export function getRepoQuotaBytes(): number {
  const parsed = Number(process.env.REPO_QUOTA_BYTES);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_REPO_QUOTA_BYTES;
}

export function getUserQuotaBytes(): number {
  const parsed = Number(process.env.USER_QUOTA_BYTES);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_USER_QUOTA_BYTES;
}

export function isVerifiedEmailRequiredForPublicRepos(): boolean {
  const raw = process.env.REQUIRE_VERIFIED_EMAIL_FOR_PUBLIC_REPOS;
  if (raw === "true") return true;
  if (raw === "false") return false;
  return (process.env.NODE_ENV || "development") !== "test";
}

/**
 * Validates environment variables using zod without leaking secret values.
 * Throws an Error with field-level details if validation fails.
 */
export function parseEnv(rawEnv: Record<string, string | undefined> = process.env): Env {
  const result = envSchema.safeParse(rawEnv);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("\n");
    throw new Error(`Invalid environment configuration:\n${issues}`);
  }
  return result.data;
}

let cachedEnv: Env | null = null;

export function getEnv(): Env {
  if (!cachedEnv) {
    cachedEnv = parseEnv(process.env);
  }
  return cachedEnv;
}

export function resetEnvCache(): void {
  cachedEnv = null;
}
