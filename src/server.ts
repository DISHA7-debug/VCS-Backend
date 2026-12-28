import dotenv from "dotenv";
import http from "node:http";
import { getEnv, shouldAutoIndexDatabase } from "./config/env";
import { logger } from "./config/logger";
import { connectDatabase, disconnectDatabase } from "./db/connection";
import { closeQueues, initQueues } from "./queues";
import { initSentry } from "./observability/sentry";
import { attachSocketServer } from "./realtime/socket";
import { closeRedisClient, ensureRedisReady, initRedisClient } from "./services/cache/redis";
import { createApp } from "./app";

dotenv.config({ quiet: true });

async function startServer(): Promise<void> {
  let env;
  try {
    env = getEnv();
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }

  if (env.REDIS_URL) {
    initRedisClient(env.REDIS_URL);
    await ensureRedisReady(1500);
    initQueues(env.REDIS_URL);
  }
  initSentry();

  const app = createApp({
    corsOrigins: env.CORS_ORIGINS,
    nodeEnv: env.NODE_ENV,
  });
  const httpServer = http.createServer(app);
  const io = attachSocketServer(httpServer, env.CORS_ORIGINS);

  try {
    await connectDatabase(env.MONGODB_URI, {
      autoIndex: shouldAutoIndexDatabase(process.env),
    });
    logger.info("MongoDB connected");
  } catch (err) {
    logger.error(
      { err: err instanceof Error ? err.message : String(err) },
      "MongoDB connection failed"
    );
  }

  httpServer.listen(env.PORT, () => {
    logger.info({ port: env.PORT }, "Server listening");
  });

  const shutdown = (signal: string) => {
    logger.info({ signal }, "Shutting down gracefully");
    io.close();
    httpServer.close(async () => {
      await Promise.all([closeQueues(), closeRedisClient(), disconnectDatabase()]);
      process.exit(0);
    });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

void startServer();
