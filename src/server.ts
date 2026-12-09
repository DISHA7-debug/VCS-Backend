import dotenv from "dotenv";
import http from "node:http";
import { getEnv } from "./config/env";
import { connectDatabase, disconnectDatabase } from "./db/connection";
import { createApp } from "./app";

dotenv.config({ quiet: true });

async function startServer(): Promise<void> {
  let env;
  try {
    env = getEnv();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }

  const app = createApp();
  const httpServer = http.createServer(app);

  // Socket.IO intentionally disabled until Phase 3.5 (authenticated handshake + room derivation)
  try {
    await connectDatabase(env.MONGODB_URI);
    console.log("MongoDB connected!");
  } catch (err) {
    console.error("MongoDB connection failed:", err instanceof Error ? err.message : err);
  }

  httpServer.listen(env.PORT, () => {
    console.log(`Server is running on PORT ${env.PORT}`);
  });

  const shutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down gracefully...`);
    httpServer.close(async () => {
      await disconnectDatabase();
      process.exit(0);
    });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

void startServer();
