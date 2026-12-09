import "dotenv/config";
import mongoose from "mongoose";
import { z } from "zod";
import { logger } from "../config/logger";
import { DEFAULT_ORPHAN_GRACE_MS, runOrphanBlobSweep } from "./orphanSweep";

const orphanSweepEnvSchema = z.object({
  MONGODB_URI: z.string().min(1, "MONGODB_URI is required"),
  S3_BUCKET: z.string().min(1, "S3_BUCKET is required"),
  S3_REGION: z.string().min(1).default("us-east-1"),
  S3_ENDPOINT: z.string().url().optional(),
  AWS_ACCESS_KEY_ID: z.string().optional(),
  AWS_SECRET_ACCESS_KEY: z.string().optional(),
});

function parseCliArgs(argv: string[]): {
  dryRun: boolean;
  gracePeriodMs: number;
  repoId?: string;
} {
  const dryRun = argv.includes("--dry-run");
  let gracePeriodMs = DEFAULT_ORPHAN_GRACE_MS;
  let repoId: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--grace-ms" && argv[i + 1]) {
      gracePeriodMs = Number.parseInt(argv[i + 1]!, 10);
    } else if (arg === "--repo" && argv[i + 1]) {
      repoId = argv[i + 1];
    }
  }

  return { dryRun, gracePeriodMs, repoId };
}

async function main(): Promise<void> {
  const env = orphanSweepEnvSchema.parse(process.env);
  const opts = parseCliArgs(process.argv.slice(2));

  await mongoose.connect(env.MONGODB_URI);
  try {
    const report = await runOrphanBlobSweep(opts);
    logger.info({ report }, "Orphan blob sweep finished");
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((err) => {
  logger.error({ err }, "Orphan blob sweep failed");
  process.exit(1);
});
