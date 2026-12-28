import express, { type Express } from "express";
import cookieParser from "cookie-parser";
import pinoHttp from "pino-http";
import { LIMITS } from "./config/constants";
import { getTrustProxySetting, type TrustProxySetting } from "./config/env";
import { logger } from "./config/logger";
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

export interface CreateAppOptions {
  corsOrigins?: string;
  rateLimitEnabled?: boolean;
  nodeEnv?: string;
  trustProxy?: TrustProxySetting;
  registerTestRoutes?: (app: Express) => void;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  const limiters = createRateLimiters(options.rateLimitEnabled);

  app.set("trust proxy", options.trustProxy ?? getTrustProxySetting());
  app.use(requestIdMiddleware);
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
  app.use(limiters.standard);

  app.get("/", (_req, res) => {
    res.status(200).send("Backend is running ✅");
  });

  app.get("/healthz", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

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
