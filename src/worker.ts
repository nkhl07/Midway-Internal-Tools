/**
 * The worker process. Run exactly one instance (npm run worker).
 *
 * It is the only process that talks to Apollo, so the API key, the rate limiter
 * and every write to Apollo live here. The web app queues jobs; this runs them.
 */
import "dotenv/config";
import { PgBoss, type Job } from "pg-boss";
import { getApolloClient } from "@/server/apollo";
import { prisma } from "@/server/db";
import { getEnv } from "@/server/env";
import { registerHandlers, scheduleJobs } from "@/server/jobs/handlers";
import { ensureQueues } from "@/server/jobs/queue";
import { log } from "@/server/log";

async function main(): Promise<void> {
  const env = getEnv();
  const apollo = getApolloClient();
  log.info("worker.starting", { apolloMode: env.apolloMode, dryRun: apollo.kind === "dry-run", plan: env.apolloPlan });
  if (env.apolloMode === "live" && apollo.kind === "dry-run") {
    log.warn("worker.dry_run", { note: "DRY_RUN is on: contact creation, enrollment and stop calls are logged, not sent to Apollo." });
  }

  const boss = new PgBoss({ connectionString: env.databaseUrl, max: 4 });
  boss.on("error", (err) => log.error("pgboss.error", { error: String(err) }));
  await boss.start({ attempts: 10 });
  await ensureQueues(boss);
  await registerHandlers(boss, { prisma, apollo });
  await scheduleJobs(boss, { prisma, apollo });
  log.info("worker.ready");

  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log.info("worker.stopping", { signal });
    try {
      // Let the running job finish its current step; pg-boss re-queues what is left.
      await boss.stop({ graceful: true, timeout: 25_000 });
      await prisma.$disconnect();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  log.error("worker.crashed", { error: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined });
  process.exit(1);
});

export type { Job };
