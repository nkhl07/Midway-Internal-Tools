/**
 * Connects queue names to job functions. Each job function takes plain
 * dependencies ({ prisma, apollo }) and data, so tests call them directly.
 */
import type { PgBoss } from "pg-boss";
import type { PrismaClient } from "@/generated/prisma/client";
import type { ApolloClient } from "@/server/apollo/client";
import { log } from "@/server/log";
import { enrichBatch } from "./enrich";
import { recoverAfterRestart, runEnrollBatch, runStop } from "./enroll";
import { QUEUES, type JobName, type JobPayloads } from "./queue";
import { failSearch, previewSearch, runSearch } from "./source";
import { runDirectory, runSyncAll, runSyncFull, runUsage } from "./sync";

export type JobDeps = { prisma: PrismaClient; apollo: ApolloClient };

type Handler<N extends JobName> = (deps: JobDeps, data: JobPayloads[N]) => Promise<unknown>;
type FinalFailure<N extends JobName> = (deps: JobDeps, data: JobPayloads[N], error: string) => Promise<void>;

async function register<N extends JobName>(boss: PgBoss, deps: JobDeps, name: N, handler: Handler<N>, onFinalFailure?: FinalFailure<N>): Promise<void> {
  const retryLimit = QUEUES[name].retryLimit ?? 2;
  // One job at a time per queue: a single rate limiter serves every job.
  await boss.work<JobPayloads[N]>(name, { batchSize: 1, pollingIntervalSeconds: 2 }, async ([job]) => {
    if (!job) return;
    const started = Date.now();
    log.info("job.start", { job: name, id: job.id, attempt: job.retryCount + 1 });
    try {
      await handler(deps, job.data);
      log.info("job.done", { job: name, id: job.id, durationMs: Date.now() - started });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      const final = job.retryCount >= retryLimit;
      log.error("job.failed", { job: name, id: job.id, attempt: job.retryCount + 1, final, error });
      if (final && onFinalFailure) await onFinalFailure(deps, job.data, error).catch(() => undefined);
      throw err;
    }
  });
}

export async function registerHandlers(boss: PgBoss, deps: JobDeps): Promise<void> {
  await register(boss, deps, "source.preview", previewSearch);
  await register(boss, deps, "source.run", runSearch, ({ prisma }, data, error) => failSearch(prisma, data.searchRunId, error));
  await register(boss, deps, "enrich.batch", enrichBatch);
  await register(boss, deps, "enroll.batch", runEnrollBatch);
  await register(boss, deps, "enroll.stop", runStop);
  await register(boss, deps, "sync.all", runSyncAll);
  await register(boss, deps, "sync.full", runSyncFull);
  await register(boss, deps, "apollo.directory", runDirectory);
  await register(boss, deps, "apollo.usage", runUsage);
  await recoverAfterRestart(deps).catch((err) => log.error("enroll.recover_failed", { error: err instanceof Error ? err.message : String(err) }));
}

/** Cron schedules (UTC). pg-boss stores them in Postgres, so calling this on every start is safe. */
export const SCHEDULES: { name: JobName; cron: string; why: string }[] = [
  { name: "sync.all", cron: "*/10 * * * *", why: "every 10 minutes" },
  { name: "sync.full", cron: "30 7 * * *", why: "nightly full pass (07:30 UTC)" },
  { name: "apollo.directory", cron: "5 * * * *", why: "hourly: Apollo users and mailboxes" },
  { name: "apollo.usage", cron: "*/30 * * * *", why: "every 30 minutes: API usage and credits" },
];

export async function scheduleJobs(boss: PgBoss, deps: JobDeps): Promise<void> {
  for (const s of SCHEDULES) await boss.schedule(s.name, s.cron, {});
  // Don't wait for the first cron tick after a deploy.
  await boss.send("apollo.directory", {});
  await boss.send("apollo.usage", {});
  await boss.send("sync.all", {});
  const full = await deps.prisma.syncCursor.findUnique({ where: { job: "sync:full" } });
  if (!full?.lastSuccessAt) await boss.send("sync.full", {});
}
