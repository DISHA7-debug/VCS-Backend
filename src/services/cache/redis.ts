import Redis from "ioredis";
import { logger } from "../../config/logger";

const REDIS_OP_TIMEOUT_MS = 1500;

let client: Redis | null = null;
let lastWarnAt = 0;
let connectInFlight: Promise<boolean> | null = null;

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

/**
 * Single-flight connection guard ensuring callers (cache ops and rate-limit-redis
 * SCRIPT LOAD hooks) wait on one shared readiness promise until the socket is "ready".
 */
export async function ensureRedisReady(timeoutMs = REDIS_OP_TIMEOUT_MS): Promise<boolean> {
  const active = getRedisClient();
  if (!active) return false;
  if (active.status === "ready") return true;
  if (active.status === "end") return false;

  if (connectInFlight) {
    return connectInFlight;
  }

  connectInFlight = (async () => {
    try {
      if ((active.status as string) === "ready") return true;
      if (active.status === "wait") {
        await Promise.race([
          active.connect(),
          new Promise<never>((_resolve, reject) =>
            setTimeout(() => reject(new Error("Redis connect timeout")), timeoutMs)
          ),
        ]);
      }

      if ((active.status as string) === "ready") return true;

      return await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          cleanup();
          resolve((active.status as string) === "ready");
        }, timeoutMs);

        const onReady = () => {
          cleanup();
          resolve(true);
        };
        const onFail = () => {
          cleanup();
          resolve(false);
        };
        const cleanup = () => {
          clearTimeout(timer);
          active.off("ready", onReady);
          active.off("error", onFail);
          active.off("close", onFail);
        };

        active.once("ready", onReady);
        active.once("error", onFail);
        active.once("close", onFail);
      });
    } catch (err) {
      warnOnceInAWhile(err, "connect");
      return false;
    } finally {
      connectInFlight = null;
    }
  })();

  return connectInFlight;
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
    const ready = await ensureRedisReady(timeoutMs);
    if (!ready) {
      return { enabled: true, ready: false, error: "Redis not ready" };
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
  connectInFlight = null;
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

export async function cacheGetJson<T>(key: string): Promise<T | null> {
  const active = getRedisClient();
  if (!active) return null;
  try {
    if (!(await ensureRedisReady())) return null;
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
    if (!(await ensureRedisReady())) return;
    await active.set(key, JSON.stringify(value), "EX", Math.floor(ttlSeconds));
  } catch (err) {
    warnOnceInAWhile(err, "cache_set");
  }
}

export async function cacheDel(...keys: string[]): Promise<void> {
  const active = getRedisClient();
  if (!active || keys.length === 0) return;
  try {
    if (!(await ensureRedisReady())) return;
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
    if (!(await ensureRedisReady())) return "0";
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
    if (!(await ensureRedisReady())) return;
    await active.incr(`rs:ver:${namespace}`);
  } catch (err) {
    warnOnceInAWhile(err, "cache_version_bump");
  }
}
