import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import { LIMITS } from "./config/constants";
import { logger } from "./config/logger";
import { requestIdMiddleware } from "./middleware/requestId";
import { errorHandler, notFoundHandler } from "./middleware/errorHandler";

// Legacy Phase 0 JS router mounted via allowJs until Phase 1B module migration
// eslint-disable-next-line @typescript-eslint/no-require-imports
const mainRouter = require("../routes/main.router");

export interface CreateAppOptions {
  registerTestRoutes?: (app: Express) => void;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();

  app.use(requestIdMiddleware);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => (req as express.Request).requestId || "unknown",
      customProps: (req) => ({ requestId: (req as express.Request).requestId }),
    })
  );

  app.use(express.json({ limit: LIMITS.JSON_BODY_MAX }));
  app.use(cors({ origin: "*" }));

  app.get("/", (_req, res) => {
    res.status(200).send("Backend is running ✅");
  });

  app.get("/healthz", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  if (options.registerTestRoutes) {
    options.registerTestRoutes(app);
  }

  app.use("/", mainRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
