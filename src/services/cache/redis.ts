import Redis from "ioredis";
import { logger } from "../../config/logger";

const REDIS_OP_TIMEOUT_MS = 1000;

let client: Redis | null = null;
let lastWarnAt = 0;

function warnOnceInAWhile(err: unknown, context: string): void {
  const now = Date.now();
  if (now - lastWarnAt < 30_000) return;
  lastWarnAt = now;
  logger.warn(
    { err: err instanceof Error ? err.message : String(err), context },
    "Redis operation failed; falling back gracefully"
  );
}

export function getConfiguredRedisUrl(
  rawEnv: Record<string, string | undefined> = process.env
): string | undefined {
  const url = rawEnv.REDIS_URL?.trim();
  return url && url.length > 0 ? url : undefined;
}

export function initRedisClient(redisUrl?: string): Redis | null {
  const targetUrl = (redisUrl ?? getConfiguredRedisUrl())?.trim();
  if (!targetUrl) {
    return null;
  }

  if (client) {
    return client;
  }

  const instance = new Redis(targetUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    enableOfflineQueue: false,
    retryStrategy: (times) => Math.min(times * 250, 5000),
  });

  instance.on("error", (err) => {
    warnOnceInAWhile(err, "client_error");
  });

  client = instance;
  return client;
}

export function getRedisClient(): Redis | null {
  if (client) {
    return client;
  }
  const url = getConfiguredRedisUrl();
  if (!url || process.env.NODE_ENV === "test") {
    return null;
  }
  return initRedisClient(url);
}

export function isRedisEnabled(): boolean {
  return Boolean(client || getConfiguredRedisUrl());
}

export function isRedisReady(): boolean {
  return client?.status === "ready";
}

export async function pingRedis(timeoutMs = 1500): Promise<{
  enabled: boolean;
  ready: boolean;
  latencyMs?: number;
  error?: string;
}> {
  const active = client;
  if (!active) {
    const url = getConfiguredRedisUrl();
    if (!url) {
      return { enabled: false, ready: false };
    }
    return { enabled: true, ready: false, error: "Redis client not initialized" };
  }

  const started = Date.now();
  try {
    if (active.status === "wait") {
      await active.connect();
    }
    await Promise.race([
      active.ping(),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("Redis ping timeout")), timeoutMs)
      ),
    ]);
    return {
      enabled: true,
      ready: true,
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    return {
      enabled: true,
      ready: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function closeRedisClient(): Promise<void> {
  const active = client;
  client = null;
  if (!active) return;

  try {
    if (active.status === "end") return;
    if (active.status === "wait") {
      active.disconnect();
      return;
    }
    await Promise.race([active.quit(), new Promise<void>((resolve) => setTimeout(resolve, 1000))]);
  } catch {
    active.disconnect();
  }
}

async function ensureConnected(instance: Redis): Promise<boolean> {
  if (instance.status === "ready") return true;
  if (instance.status === "wait") {
    try {
      await Promise.race([
        instance.connect(),
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error("Redis connect timeout")), REDIS_OP_TIMEOUT_MS)
        ),
      ]);
      return (instance.status as string) === "ready";
    } catch (err) {
      warnOnceInAWhile(err, "connect");
      return false;
    }
  }
  return false;
}

export async function cacheGetJson<T>(key: string): Promise<T | null> {
  const active = getRedisClient();
  if (!active) return null;
  try {
    if (!(await ensureConnected(active))) return null;
    const raw = await active.get(key);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch (err) {
    warnOnceInAWhile(err, "cache_get");
    return null;
  }
}

export async function cacheSetJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  const active = getRedisClient();
  if (!active || ttlSeconds <= 0) return;
  try {
    if (!(await ensureConnected(active))) return;
    await active.set(key, JSON.stringify(value), "EX", Math.floor(ttlSeconds));
  } catch (err) {
    warnOnceInAWhile(err, "cache_set");
  }
}

export async function cacheDel(...keys: string[]): Promise<void> {
  const active = getRedisClient();
  if (!active || keys.length === 0) return;
  try {
    if (!(await ensureConnected(active))) return;
    await active.del(...keys);
  } catch (err) {
    warnOnceInAWhile(err, "cache_del");
  }
}

export async function cacheGetOrSet<T>(
  key: string,
  ttlSeconds: number,
  loader: () => Promise<T>
): Promise<T> {
  const cached = await cacheGetJson<T>(key);
  if (cached !== null) {
    return cached;
  }
  const fresh = await loader();
  await cacheSetJson(key, fresh, ttlSeconds);
  return fresh;
}

export async function getCacheVersion(namespace: string): Promise<string> {
  const active = getRedisClient();
  if (!active) return "0";
  try {
    if (!(await ensureConnected(active))) return "0";
    const value = await active.get(`rs:ver:${namespace}`);
    return value || "0";
  } catch (err) {
    warnOnceInAWhile(err, "cache_version_get");
    return "0";
  }
}

export async function bumpCacheVersion(namespace: string): Promise<void> {
  const active = getRedisClient();
  if (!active) return;
  try {
    if (!(await ensureConnected(active))) return;
    await active.incr(`rs:ver:${namespace}`);
  } catch (err) {
    warnOnceInAWhile(err, "cache_version_bump");
  }
}
