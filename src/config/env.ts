import { z } from "zod";

const emptyToUndefined = (val: unknown): unknown =>
  typeof val === "string" && val.trim() === "" ? undefined : val;

const optionalString = () => z.preprocess(emptyToUndefined, z.string().min(1).optional());
const optionalUrl = () => z.preprocess(emptyToUndefined, z.string().url().optional());

export const STORAGE_PROVIDERS = ["minio", "s3", "r2", "azure"] as const;
export type StorageProviderType = (typeof STORAGE_PROVIDERS)[number];

export function resolveStorageProviderType(
  rawEnv: Record<string, string | undefined> = process.env
): StorageProviderType {
  const explicit = rawEnv.STORAGE_PROVIDER?.trim().toLowerCase();
  if (explicit) {
    if ((STORAGE_PROVIDERS as readonly string[]).includes(explicit)) {
      return explicit as StorageProviderType;
    }
    throw new Error(
      `Invalid STORAGE_PROVIDER '${rawEnv.STORAGE_PROVIDER}': expected one of ${STORAGE_PROVIDERS.join(", ")}`
    );
  }
  if (rawEnv.S3_ENDPOINT?.trim()) {
    return "minio";
  }
  if (rawEnv.AZURE_STORAGE_CONNECTION_STRING?.trim() || rawEnv.AZURE_STORAGE_ACCOUNT_NAME?.trim()) {
    return "azure";
  }
  return "s3";
}

export const storageEnvFields = {
  STORAGE_PROVIDER: z.preprocess(emptyToUndefined, z.enum(STORAGE_PROVIDERS).optional()),

  S3_BUCKET: optionalString(),
  S3_REGION: optionalString(),
  S3_ENDPOINT: optionalUrl(),
  AWS_ACCESS_KEY_ID: optionalString(),
  AWS_SECRET_ACCESS_KEY: optionalString(),

  AZURE_STORAGE_ACCOUNT_NAME: optionalString(),
  AZURE_STORAGE_CONTAINER: optionalString(),
  AZURE_STORAGE_CONNECTION_STRING: optionalString(),
  AZURE_STORAGE_ENDPOINT: optionalUrl(),
};

export function validateStorageEnvFields(
  data: {
    NODE_ENV?: string;
    STORAGE_PROVIDER?: StorageProviderType;
    S3_BUCKET?: string;
    S3_REGION?: string;
    S3_ENDPOINT?: string;
    AWS_ACCESS_KEY_ID?: string;
    AWS_SECRET_ACCESS_KEY?: string;
    AZURE_STORAGE_ACCOUNT_NAME?: string;
    AZURE_STORAGE_CONTAINER?: string;
    AZURE_STORAGE_CONNECTION_STRING?: string;
    AZURE_STORAGE_ENDPOINT?: string;
  },
  ctx: z.RefinementCtx
): StorageProviderType {
  const provider: StorageProviderType =
    data.STORAGE_PROVIDER ??
    (data.S3_ENDPOINT
      ? "minio"
      : data.AZURE_STORAGE_CONNECTION_STRING || data.AZURE_STORAGE_ACCOUNT_NAME
        ? "azure"
        : "s3");

  if (provider === "azure") {
    if (!data.AZURE_STORAGE_CONTAINER) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["AZURE_STORAGE_CONTAINER"],
        message: "AZURE_STORAGE_CONTAINER is required when STORAGE_PROVIDER=azure",
      });
    }
    if (data.NODE_ENV === "production") {
      if (data.AZURE_STORAGE_CONNECTION_STRING) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["AZURE_STORAGE_CONNECTION_STRING"],
          message:
            "AZURE_STORAGE_CONNECTION_STRING is allowed only for local Azurite dev/test; use AZURE_STORAGE_ACCOUNT_NAME + Managed Identity in production",
        });
      }
      if (!data.AZURE_STORAGE_ACCOUNT_NAME) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["AZURE_STORAGE_ACCOUNT_NAME"],
          message:
            "AZURE_STORAGE_ACCOUNT_NAME is required in production when STORAGE_PROVIDER=azure",
        });
      }
    } else if (!data.AZURE_STORAGE_CONNECTION_STRING && !data.AZURE_STORAGE_ACCOUNT_NAME) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["AZURE_STORAGE_ACCOUNT_NAME"],
        message:
          "Set AZURE_STORAGE_CONNECTION_STRING (for Azurite) or AZURE_STORAGE_ACCOUNT_NAME when STORAGE_PROVIDER=azure",
      });
    }
    return provider;
  }

  if (!data.S3_BUCKET) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["S3_BUCKET"],
      message: `S3_BUCKET is required when STORAGE_PROVIDER=${provider}`,
    });
  }
  if (!data.S3_REGION) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["S3_REGION"],
      message: `S3_REGION is required when STORAGE_PROVIDER=${provider}`,
    });
  }
  if (provider === "minio" && !data.S3_ENDPOINT) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["S3_ENDPOINT"],
      message: "S3_ENDPOINT is required when STORAGE_PROVIDER=minio",
    });
  }
  if (provider === "r2") {
    if (!data.S3_ENDPOINT) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["S3_ENDPOINT"],
        message: "S3_ENDPOINT is required when STORAGE_PROVIDER=r2",
      });
    }
    if (!data.AWS_ACCESS_KEY_ID || !data.AWS_SECRET_ACCESS_KEY) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["AWS_ACCESS_KEY_ID"],
        message:
          "AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY are required when STORAGE_PROVIDER=r2",
      });
    }
  }
  return provider;
}

const rawEnvSchema = z.object({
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

  ...storageEnvFields,

  REDIS_URL: optionalString(),
  REDIS_REQUIRED: z.preprocess((val) => val === "true" || val === true, z.boolean().default(false)),
  BULLMQ_EMAIL_ENABLED: z.preprocess(
    (val) => val === "true" || val === true,
    z.boolean().default(false)
  ),
  MONGO_AUTO_INDEX: z.preprocess((val) => {
    if (val === "true" || val === true) return true;
    if (val === "false" || val === false) return false;
    return undefined;
  }, z.boolean().optional()),

  SES_FROM: z.string().email().default("no-reply@reposphere.local"),
  SMTP_URL: optionalString(),

  GITHUB_CLIENT_ID: optionalString(),
  GITHUB_CLIENT_SECRET: optionalString(),

  APP_URL: z.string().url().default("http://localhost:5173"),
  API_URL: z.string().url().default("http://localhost:3002"),
  SENTRY_DSN: optionalUrl(),
  SENTRY_TRACES_SAMPLE_RATE: optionalString(),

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

export const envSchema = rawEnvSchema
  .superRefine((data, ctx) => {
    validateStorageEnvFields(data, ctx);
  })
  .transform((data) => ({
    ...data,
    STORAGE_PROVIDER: (data.STORAGE_PROVIDER ??
      (data.S3_ENDPOINT
        ? "minio"
        : data.AZURE_STORAGE_CONNECTION_STRING || data.AZURE_STORAGE_ACCOUNT_NAME
          ? "azure"
          : "s3")) as StorageProviderType,
  }));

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

export function shouldAutoIndexDatabase(
  rawEnv: Record<string, string | undefined> = process.env
): boolean {
  if (rawEnv.MONGO_AUTO_INDEX === "true") return true;
  if (rawEnv.MONGO_AUTO_INDEX === "false") return false;
  return (rawEnv.NODE_ENV || "development") !== "production";
}

export function resetEnvCache(): void {
  cachedEnv = null;
}
