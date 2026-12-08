/**
 * Job names, payloads and the "send" side of the queue (pg-boss on Postgres, no Redis).
 *
 * The web process only sends. The worker process (src/worker.ts) is the only
 * place jobs run, and therefore the only place that talks to Apollo.
 */
import { PgBoss, type Queue, type SendOptions } from "pg-boss";

export type JobPayloads = {
  "source.preview": { searchRunId: string };
  "source.run": { searchRunId: string };
  "enrich.batch": { prospectIds: string[]; userId: string; searchRunId?: string };
  "enroll.batch": { batchId: string; prospectIds: string[]; senderUserId: string };
  "enroll.stop": { prospectId: string; userId: string };
  "sync.all": { requestedByUserId?: string };
  "sync.full": Record<string, never>;
  "apollo.directory": { requestedByUserId?: string };
  "apollo.usage": Record<string, never>;
};
export type JobName = keyof JobPayloads;

type QueueConfig = Omit<Queue, "name">;

/**
 * Retry rules per queue.
 * - Enroll and stop are never retried by the queue: the enroll code is idempotent,
 *   but an automatic retry is not something we want near "send email" (the brief:
 *   "never auto-retry"). Unfinished rows are settled by the recovery pass instead.
 * - Sync jobs are "stately": at most one queued and one running, so "Sync now"
 *   pressed ten times is one extra sync.
 */
export const QUEUES: Record<JobName, QueueConfig> = {
  "source.preview": { retryLimit: 1, retryDelay: 15, expireInSeconds: 300 },
  "source.run": { retryLimit: 3, retryDelay: 60, retryBackoff: true, expireInSeconds: 4 * 3600 },
  "enrich.batch": { retryLimit: 2, retryDelay: 60, retryBackoff: true, expireInSeconds: 2 * 3600 },
  "enroll.batch": { retryLimit: 0, expireInSeconds: 1800 },
  "enroll.stop": { retryLimit: 0, expireInSeconds: 300 },
  "sync.all": { policy: "stately", retryLimit: 0, expireInSeconds: 1800 },
  "sync.full": { policy: "stately", retryLimit: 0, expireInSeconds: 6 * 3600 },
  "apollo.directory": { policy: "stately", retryLimit: 1, retryDelay: 30, expireInSeconds: 600 },
  "apollo.usage": { policy: "stately", retryLimit: 0, expireInSeconds: 300 },
};

export async function ensureQueues(boss: PgBoss): Promise<void> {
  const existing = new Set((await boss.getQueues()).map((q) => q.name));
  for (const [name, config] of Object.entries(QUEUES)) {
    if (!existing.has(name)) await boss.createQueue(name, config);
  }
}

const globalForBoss = globalThis as unknown as { __boss?: Promise<PgBoss> };

/** A send-only pg-boss for the web process: no maintenance loops, no cron. */
function sender(): Promise<PgBoss> {
  if (!globalForBoss.__boss) {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is not set");
    globalForBoss.__boss = (async () => {
      const boss = new PgBoss({ connectionString, supervise: false, schedule: false, max: process.env.VERCEL ? 1 : 2 });
      boss.on("error", (err) => console.error(JSON.stringify({ level: "error", msg: "pgboss.error", error: String(err) })));
      await boss.start();
      await ensureQueues(boss);
      return boss;
    })();
    globalForBoss.__boss.catch(() => {
      globalForBoss.__boss = undefined; // let the next call try again
    });
  }
  return globalForBoss.__boss;
}

/** Queue a job. Returns the job id, or null if the queue's policy dropped it as a duplicate. */
export async function enqueue<N extends JobName>(name: N, data: JobPayloads[N], options: SendOptions = {}): Promise<string | null> {
  const boss = await sender();
  return boss.send(name, data as object, options);
}
