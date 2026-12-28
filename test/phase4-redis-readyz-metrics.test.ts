import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../src/app";
import { connectDatabase, disconnectDatabase } from "../src/db/connection";
import { ensureAllDatabaseIndexes } from "../src/db/ensureIndexes";
import { RepositoryModel } from "../src/db/models/Repository";
import { UserModel } from "../src/db/models/User";
import { createRepository, listPublicRepositories } from "../src/modules/repos/repos.service";
import {
  bumpCacheVersion,
  cacheGetOrSet,
  closeRedisClient,
  ensureRedisReady,
  getCacheVersion,
  initRedisClient,
  pingRedis,
} from "../src/services/cache/redis";
import { resetMetricsForTests } from "../src/services/metrics/metrics";

const TEST_MONGO_URI =
  process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/reposphere_phase4_test";
const TEST_REDIS_URL = process.env.TEST_REDIS_URL || "redis://127.0.0.1:6379";

describe("Phase 4: Redis Cache, Probes (/readyz, /metrics), and Explicit DB Indexes", () => {
  beforeAll(async () => {
    await connectDatabase(TEST_MONGO_URI);
    await Promise.all([
      UserModel.deleteMany({}),
      RepositoryModel.deleteMany({}),
      UserModel.init(),
      RepositoryModel.init(),
    ]);
  });

  afterAll(async () => {
    await closeRedisClient();
    await Promise.all([UserModel.deleteMany({}), RepositoryModel.deleteMany({})]);
    await disconnectDatabase();
  });

  beforeEach(async () => {
    await closeRedisClient();
    resetMetricsForTests();
    delete process.env.REDIS_URL;
    delete process.env.REDIS_REQUIRED;
  });

  it("exposes /readyz (200 healthy, 503 degraded) and Prometheus /metrics", async () => {
    const healthyApp = createApp({
      checkStorageReady: async () => true,
    });

    const readyRes = await request(healthyApp).get("/readyz");
    expect(readyRes.status).toBe(200);
    expect(readyRes.body).toEqual({
      status: "ready",
      checks: {
        mongo: "ok",
        storage: "ok",
        redis: "disabled",
      },
    });

    const metricsRes = await request(healthyApp).get("/metrics");
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.headers["content-type"]).toContain("text/plain");
    expect(metricsRes.text).toContain("process_uptime_seconds");
    expect(metricsRes.text).toContain("reposphere_mongodb_connected 1");
    expect(metricsRes.text).toContain(
      'http_requests_total{method="GET",route="/readyz",status_class="2xx"} 1'
    );

    const degradedStorageApp = createApp({
      checkStorageReady: async () => false,
    });
    const degradedRes = await request(degradedStorageApp).get("/readyz");
    expect(degradedRes.status).toBe(503);
    expect(degradedRes.body.status).toBe("degraded");
    expect(degradedRes.body.checks.storage).toBe("down");
  });

  it("caches explore queries in Redis and invalidates atomically on repo mutations", async () => {
    const client = initRedisClient(TEST_REDIS_URL);
    expect(client).not.toBeNull();
    const ping = await pingRedis(2000);
    expect(ping.enabled).toBe(true);
    expect(ping.ready).toBe(true);

    let calls = 0;
    const key = `rs:test:phase4:${Date.now()}`;
    const first = await cacheGetOrSet(key, 15, async () => {
      calls += 1;
      return { value: 42 };
    });
    const second = await cacheGetOrSet(key, 15, async () => {
      calls += 1;
      return { value: 99 };
    });
    expect(first).toEqual({ value: 42 });
    expect(second).toEqual({ value: 42 });
    expect(calls).toBe(1);

    const user = await UserModel.create({
      username: "phase4tester",
      email: "phase4@example.com",
      passwordHash: "hash",
      emailVerified: true,
    });

    const before = await listPublicRepositories({ limit: 10 });
    const verBefore = await getCacheVersion("explore");

    await createRepository({
      ownerId: String(user._id),
      name: "cached-repo",
      visibility: "public",
    });

    const verAfter = await getCacheVersion("explore");
    expect(Number(verAfter)).toBeGreaterThan(Number(verBefore));

    const after = await listPublicRepositories({ limit: 10 });
    expect(after.items.length).toBe(before.items.length + 1);
    expect(after.items.some((r) => r.name === "cached-repo")).toBe(true);
  });

  it("falls back gracefully without crashing when Redis is unreachable", async () => {
    initRedisClient("redis://127.0.0.1:59999");
    const ping = await pingRedis(300);
    expect(ping.enabled).toBe(true);
    expect(ping.ready).toBe(false);

    let loaderCalled = false;
    const value = await cacheGetOrSet("rs:test:unreachable", 10, async () => {
      loaderCalled = true;
      return { fallback: true };
    });
    expect(loaderCalled).toBe(true);
    expect(value).toEqual({ fallback: true });

    await expect(bumpCacheVersion("explore")).resolves.toBeUndefined();

    process.env.REDIS_REQUIRED = "true";
    const app = createApp({ checkStorageReady: async () => true });
    const readyRes = await request(app).get("/readyz");
    expect(readyRes.status).toBe(503);
    expect(readyRes.body.checks.redis).toBe("degraded");
  });

  it("handles concurrent ensureRedisReady calls and gzip compression cleanly", async () => {
    initRedisClient(TEST_REDIS_URL);
    const readiness = await Promise.all(Array.from({ length: 8 }, () => ensureRedisReady(2000)));
    expect(readiness.every((v) => v === true)).toBe(true);

    const app = createApp({ rateLimitEnabled: true, checkStorageReady: async () => true });
    const res = await request(app).get("/docs/openapi.json").set("Accept-Encoding", "gzip");
    expect(res.status).toBe(200);
    expect(res.headers["content-encoding"]).toBe("gzip");
  });

  it("idempotently ensures database indexes across all collections", async () => {
    const summary = await ensureAllDatabaseIndexes();
    expect(summary.modelsProcessed).toBeGreaterThanOrEqual(17);
    const repoCollection = summary.collections.find((c) => c.name === "repositories");
    expect(repoCollection?.indexCount).toBeGreaterThanOrEqual(2);
  });
});
