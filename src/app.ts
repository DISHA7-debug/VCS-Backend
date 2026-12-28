import express, { type Express } from "express";
import compression from "compression";
import cookieParser from "cookie-parser";
import pinoHttp from "pino-http";
import swaggerUi from "swagger-ui-express";
import { LIMITS } from "./config/constants";
import { getTrustProxySetting, type TrustProxySetting } from "./config/env";
import { logger } from "./config/logger";
import { isDatabaseReady } from "./db/connection";
import { requestIdMiddleware } from "./middleware/requestId";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler";
import { mongoSanitizeMiddleware } from "./middleware/mongoSanitize";
import { createCorsMiddleware, createHelmetMiddleware } from "./middleware/security";
import { createRateLimiters } from "./middleware/rateLimit";
import { createAuthRouter } from "./modules/auth/auth.routes";
import { createNotificationsRouter } from "./modules/notifications/notifications.routes";
import { createReposRouter } from "./modules/repos/repos.routes";
import { createSearchRouter } from "./modules/search/search.routes";
import { createMeRouter } from "./modules/users/me.routes";
import { createUsersRouter } from "./modules/users/users.routes";
import { buildOpenApiSpec } from "./openapi/spec";
import { pingRedis } from "./services/cache/redis";
import { metricsMiddleware, renderPrometheusMetrics } from "./services/metrics/metrics";
import { createStorageProviderFromEnv } from "./services/storage";

export interface CreateAppOptions {
  corsOrigins?: string;
  rateLimitEnabled?: boolean;
  nodeEnv?: string;
  trustProxy?: TrustProxySetting;
  checkStorageReady?: () => Promise<boolean>;
  registerTestRoutes?: (app: Express) => void;
}

const READYZ_PROBE_KEY = `repos/000000000000000000000000/objects/${"0".repeat(64)}`;

async function probeStorageReady(): Promise<boolean> {
  try {
    const provider = createStorageProviderFromEnv();
    await Promise.race([
      provider.head(READYZ_PROBE_KEY),
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error("Storage readiness timeout")), 2000)
      ),
    ]);
    return true;
  } catch {
    return false;
  }
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  const limiters = createRateLimiters(options.rateLimitEnabled);

  app.set("trust proxy", options.trustProxy ?? getTrustProxySetting());
  app.use(requestIdMiddleware);
  app.use(metricsMiddleware);
  app.use(compression({ threshold: 512 }));
  app.use(createHelmetMiddleware(options.nodeEnv));
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as express.Request).requestId || "unknown",
      customProps: (req) => ({ requestId: (req as express.Request).requestId }),
    })
  );

  app.use(createCorsMiddleware(options.corsOrigins));
  app.use(cookieParser());
  app.use(express.json({ limit: LIMITS.JSON_BODY_MAX }));
  app.use(mongoSanitizeMiddleware);

  app.get("/", (_req, res) => {
    res.status(200).send("Backend is running ✅");
  });

  app.get("/healthz", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  app.get("/readyz", async (_req, res) => {
    const mongoReady = isDatabaseReady();
    const [storageReady, redisStatus] = await Promise.all([
      options.checkStorageReady ? options.checkStorageReady() : probeStorageReady(),
      pingRedis(1000),
    ]);

    const redisRequired = process.env.REDIS_REQUIRED === "true";
    const redisHealthy = !redisStatus.enabled || !redisRequired || redisStatus.ready;
    const ready = mongoReady && storageReady && redisHealthy;

    res.status(ready ? 200 : 503).json({
      status: ready ? "ready" : "degraded",
      checks: {
        mongo: mongoReady ? "ok" : "down",
        storage: storageReady ? "ok" : "down",
        redis: redisStatus.enabled ? (redisStatus.ready ? "ok" : "degraded") : "disabled",
      },
    });
  });

  app.get("/metrics", (_req, res) => {
    res.setHeader("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    res.status(200).send(renderPrometheusMetrics());
  });

  const openApiDocument = buildOpenApiSpec();
  app.get("/docs/openapi.json", (_req, res) => {
    res.status(200).json(openApiDocument);
  });
  app.use(
    "/docs",
    (_req: express.Request, res: express.Response, next: express.NextFunction) => {
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; object-src 'none'"
      );
      next();
    },
    swaggerUi.serve,
    swaggerUi.setup(openApiDocument, {
      customSiteTitle: "RepoSphere API Documentation",
    })
  );

  app.use(limiters.standard);

  if (options.registerTestRoutes) {
    options.registerTestRoutes(app);
  }

  app.use("/api/v1/auth", createAuthRouter(limiters));
  app.use("/api/v1/me", createMeRouter());
  app.use("/api/v1/users", createUsersRouter());
  app.use("/api/v1/repos", createReposRouter(limiters));
  app.use("/api/v1/search", createSearchRouter());
  app.use("/api/v1/notifications", createNotificationsRouter());

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
