import dotenv from "dotenv";
import { Worker } from "bullmq";
import { getEnv } from "./config/env";
import { logger } from "./config/logger";
import { connectDatabase, disconnectDatabase } from "./db/connection";
import { runOrphanBlobSweep } from "./jobs/orphanSweep";
import {
  EMAIL_QUEUE_NAME,
  MAINTENANCE_QUEUE_NAME,
  resolveQueueConnection,
  type EmailJobData,
  type OrphanSweepJobData,
} from "./queues";
import { getMailSender } from "./services/mail/MailSender";
import { createStorageProviderFromEnv } from "./services/storage";

dotenv.config({ quiet: true });

async function startWorker(): Promise<void> {
  const env = getEnv();
  const redisUrl = env.REDIS_URL?.trim();
  if (!redisUrl) {
    logger.error("REDIS_URL is required to run the BullMQ worker");
    process.exit(1);
  }

  await connectDatabase(env.MONGODB_URI, { autoIndex: false });
  const connection = resolveQueueConnection(redisUrl);
  const storage = createStorageProviderFromEnv();

  const emailWorker = new Worker<EmailJobData>(
    EMAIL_QUEUE_NAME,
    async (job) => {
      await getMailSender().send(job.data);
    },
    { connection, concurrency: 5 }
  );

  const maintenanceWorker = new Worker<OrphanSweepJobData>(
    MAINTENANCE_QUEUE_NAME,
    async (job) => {
      const report = await runOrphanBlobSweep({
        dryRun: job.data.dryRun ?? false,
        gracePeriodMs: job.data.gracePeriodMs,
        storage,
      });
      logger.info({ report }, "Worker orphan sweep completed");
    },
    { connection, concurrency: 1 }
  );

  emailWorker.on("failed", (job, err) => {
    logger.error({ jobId: job?.id, err: err.message }, "Email worker job failed");
  });

  maintenanceWorker.on("failed", (job, err) => {
    logger.error({ jobId: job?.id, err: err.message }, "Maintenance worker job failed");
  });

  logger.info(
    { queues: [EMAIL_QUEUE_NAME, MAINTENANCE_QUEUE_NAME] },
    "RepoSphere BullMQ worker started"
  );

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "Shutting down BullMQ worker");
    await Promise.all([emailWorker.close(), maintenanceWorker.close()]);
    await disconnectDatabase();
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

void startWorker();
