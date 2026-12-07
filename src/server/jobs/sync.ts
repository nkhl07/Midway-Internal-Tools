/** Queue wrappers for the sync jobs. The work itself lives in src/server/sync. */
import type { PrismaClient } from "@/generated/prisma/client";
import type { ApolloClient } from "@/server/apollo/client";
import { log } from "@/server/log";
import { CURSOR, writeCursor } from "@/server/sync/cursor";
import { syncDirectory } from "@/server/sync/directory";
import { syncAll } from "@/server/sync/run";
import { syncUsage } from "@/server/sync/usage";

type Deps = { prisma: PrismaClient; apollo: ApolloClient };

/**
 * The regular and the nightly sync are separate queues, so they could start at
 * the same moment. They read and write the same rows, so they take turns.
 * (There is exactly one worker process, so an in-process queue is enough.)
 */
let turn: Promise<unknown> = Promise.resolve();
function inTurn<T>(fn: () => Promise<T>): Promise<T> {
  const next = turn.then(fn, fn);
  turn = next.catch(() => undefined);
  return next;
}

export async function runSyncAll(deps: Deps, data: { requestedByUserId?: string }): Promise<void> {
  await inTurn(() => syncAll(deps, { manual: !!data.requestedByUserId }));
}

export async function runSyncFull(deps: Deps): Promise<void> {
  await inTurn(() => syncAll(deps, { full: true }));
}

export async function runDirectory(deps: Deps): Promise<void> {
  const now = new Date();
  try {
    const stats = await syncDirectory(deps, now);
    await writeCursor(deps.prisma, CURSOR.directory, { ok: true, at: now, position: stats });
    log.info("directory.done", stats);
  } catch (err) {
    await writeCursor(deps.prisma, CURSOR.directory, { ok: false, at: now, error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}

export async function runUsage(deps: Deps): Promise<void> {
  const now = new Date();
  try {
    const stats = await syncUsage(deps, now);
    await writeCursor(deps.prisma, CURSOR.usage, { ok: true, at: now, position: stats });
  } catch (err) {
    await writeCursor(deps.prisma, CURSOR.usage, { ok: false, at: now, error: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}
