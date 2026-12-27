import "dotenv/config";
import mongoose from "mongoose";
import { z } from "zod";
import { storageEnvFields, validateStorageEnvFields } from "../config/env";
import { logger } from "../config/logger";
import { assertSeedAllowed, runSeedDemo } from "./seedDemo";

const seedEnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    MONGODB_URI: z.string().min(1, "MONGODB_URI is required"),
    JWT_ACCESS_SECRET: z.string().min(32, "JWT_ACCESS_SECRET (min 32 chars) is required"),
    ...storageEnvFields,
  })
  .superRefine((data, ctx) => {
    validateStorageEnvFields(data, ctx);
  });

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const allowProduction =
    args.includes("--allow-production") || process.env.ALLOW_PRODUCTION_SEED === "true";

  assertSeedAllowed(process.env.NODE_ENV, allowProduction);

  const env = seedEnvSchema.parse(process.env);
  await mongoose.connect(env.MONGODB_URI);

  try {
    const summary = await runSeedDemo({ allowProduction });
    console.log(
      `Demo seed complete for @${summary.username} (${summary.userCreated ? "created user" : "existing user"}):`
    );
    for (const repo of summary.repos) {
      console.log(
        `  - ${summary.username}/${repo.name}: ${repo.status} (${repo.commitsPushed} commits pushed, head=${repo.headHash?.slice(0, 12) ?? "none"})`
      );
    }
    console.log(`  - issues created: ${summary.issuesCreated}`);
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  logger.error({ err }, "Demo seed script failed");
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
