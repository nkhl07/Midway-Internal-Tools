/**
 * Enroll and stop jobs. The dedup logic itself lives in src/server/dedup/enroll.ts;
 * these wrappers record the outcome of one "Enroll" click for the sender to read.
 */
import type { PrismaClient } from "@/generated/prisma/client";
import type { ApolloClient } from "@/server/apollo/client";
import { enrollBatch, recoverPendingEnrollments, stopEnrollment, type EnrollOutcome } from "@/server/dedup/enroll";
import { log } from "@/server/log";

type Deps = { prisma: PrismaClient; apollo: ApolloClient };

export type StoredOutcome = { prospectId: string; status: EnrollOutcome["status"]; reason?: string; code?: string };

function store(o: EnrollOutcome): StoredOutcome {
  if (o.status === "ACTIVE") return { prospectId: o.prospectId, status: o.status };
  if (o.status === "REJECTED") return { prospectId: o.prospectId, status: o.status, reason: o.reason, code: o.code };
  return { prospectId: o.prospectId, status: o.status, reason: o.reason };
}

export async function runEnrollBatch({ prisma, apollo }: Deps, data: { batchId: string; prospectIds: string[]; senderUserId: string }): Promise<void> {
  const started = await prisma.enrollBatch.updateMany({ where: { id: data.batchId, status: "QUEUED" }, data: { status: "RUNNING" } });
  // Not QUEUED means this batch already ran (or is running): never run it twice.
  if (started.count === 0) return;
  try {
    const result = await enrollBatch(prisma, apollo, { prospectIds: data.prospectIds, senderUserId: data.senderUserId, batchId: data.batchId });
    await prisma.enrollBatch.update({
      where: { id: data.batchId },
      data: { status: "DONE", outcomes: result.outcomes.map(store), dryRun: apollo.kind === "dry-run", finishedAt: new Date() },
    });
    const count = (s: string) => result.outcomes.filter((o) => o.status === s).length;
    log.info("enroll.batch_done", { batchId: data.batchId, active: count("ACTIVE"), failed: count("FAILED"), pending: count("PENDING"), rejected: count("REJECTED") });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    await prisma.enrollBatch.update({ where: { id: data.batchId }, data: { status: "FAILED", error: error.slice(0, 500), finishedAt: new Date() } });
    throw err;
  }
}

export async function runStop({ prisma, apollo }: Deps, data: { prospectId: string; userId: string }): Promise<void> {
  const fail = (message: string) =>
    prisma.enrollment.updateMany({ where: { prospectId: data.prospectId, status: { in: ["ACTIVE", "PAUSED", "PENDING"] } }, data: { stopError: message.slice(0, 500) } });
  try {
    const result = await stopEnrollment(prisma, apollo, data);
    if (!result.ok) await fail(result.message);
    log.info("enroll.stop", { prospectId: data.prospectId, ok: result.ok, message: result.message });
  } catch (err) {
    // The sequence is still running in Apollo: say so on the member's queue so they can retry.
    await fail(`Apollo did not confirm the stop: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
}

/** On worker start: batches left RUNNING by a crash are closed, and unconfirmed enrollments are settled by asking Apollo. */
export async function recoverAfterRestart({ prisma, apollo }: Deps): Promise<void> {
  const stale = await prisma.enrollBatch.updateMany({
    where: { status: "RUNNING" },
    data: { status: "FAILED", error: "The worker restarted while this batch was running. Enrollments already sent are being confirmed with Apollo.", finishedAt: new Date() },
  });
  const recovered = await recoverPendingEnrollments(prisma, apollo, { olderThanMs: 60_000 });
  if (stale.count > 0 || recovered.activated + recovered.failed + recovered.stillPending > 0) {
    log.warn("enroll.recovered", { staleBatches: stale.count, ...recovered });
  }
}
