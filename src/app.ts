import express, { type Express } from "express";
import cors from "cors";
import { LIMITS } from "./config/constants";

// Legacy Phase 0 JS router mounted via allowJs until Phase 1B module migration
// eslint-disable-next-line @typescript-eslint/no-require-imports
const mainRouter = require("../routes/main.router");

export function createApp(): Express {
  const app = express();

  app.use(express.json({ limit: LIMITS.JSON_BODY_MAX }));
  app.use(cors({ origin: "*" }));

  app.get("/", (_req, res) => {
    res.status(200).send("Backend is running ✅");
  });

  app.get("/healthz", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });

  app.use("/", mainRouter);

  return app;
}
