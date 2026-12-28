import { Queue } from "bullmq";
import { logger } from "../config/logger";
import { isRedisReady } from "../services/cache/redis";
import { getMailSender, type MailMessage } from "../services/mail/MailSender";

export const EMAIL_QUEUE_NAME = "reposphere-email";
export const MAINTENANCE_QUEUE_NAME = "reposphere-maintenance";

export type EmailJobData = MailMessage;
export interface OrphanSweepJobData {
  dryRun?: boolean;
  gracePeriodMs?: number;
}

let emailQueue: Queue<EmailJobData> | null = null;
let maintenanceQueue: Queue<OrphanSweepJobData> | null = null;

function resolveQueueConnection(redisUrl: string) {
  const parsed = new URL(redisUrl);
  const db =
    parsed.pathname && parsed.pathname !== "/" ? Number(parsed.pathname.slice(1)) : undefined;
  return {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 6379,
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    db: Number.isInteger(db) ? db : undefined,
    tls: parsed.protocol === "rediss:" ? {} : undefined,
    maxRetriesPerRequest: null,
  };
}

export function initQueues(redisUrl?: string): void {
  const url = (redisUrl ?? process.env.REDIS_URL)?.trim();
  if (!url) return;

  const connection = resolveQueueConnection(url);
  if (!emailQueue) {
    emailQueue = new Queue<EmailJobData>(EMAIL_QUEUE_NAME, {
      connection,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: "exponential", delay: 2000 },
        removeOnComplete: 100,
        removeOnFail: 200,
      },
    });
  }
  if (!maintenanceQueue) {
    maintenanceQueue = new Queue<OrphanSweepJobData>(MAINTENANCE_QUEUE_NAME, {
      connection,
      defaultJobOptions: {
        attempts: 2,
        removeOnComplete: 50,
        removeOnFail: 50,
      },
    });
  }
}

export async function closeQueues(): Promise<void> {
  await Promise.all([
    emailQueue ? emailQueue.close().catch(() => undefined) : Promise.resolve(),
    maintenanceQueue ? maintenanceQueue.close().catch(() => undefined) : Promise.resolve(),
  ]);
  emailQueue = null;
  maintenanceQueue = null;
}

/**
 * Enqueues an outbound email when BullMQ + Redis are active in non-test environments,
 * or sends inline immediately as a safe fallback so emails never drop when Redis is absent.
 */
export async function dispatchEmail(message: MailMessage): Promise<"queued" | "inline"> {
  if (
    process.env.NODE_ENV !== "test" &&
    process.env.BULLMQ_EMAIL_ENABLED === "true" &&
    emailQueue &&
    isRedisReady()
  ) {
    try {
      await emailQueue.add("send-email", message);
      return "queued";
    } catch (err) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "Failed to enqueue email job; falling back to inline send"
      );
    }
  }

  await getMailSender().send(message);
  return "inline";
}

export async function enqueueOrphanSweepJob(data: OrphanSweepJobData = {}): Promise<string | null> {
  if (!maintenanceQueue) {
    return null;
  }
  const job = await maintenanceQueue.add("orphan-sweep", data);
  return job.id ?? null;
}

export { resolveQueueConnection };
