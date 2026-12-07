import type { PrismaClient } from "@/generated/prisma/client";
import { CURSOR } from "./cursor";
import type { SyncReport } from "./run";

export type SyncStatus = {
  lastRunAt: Date | null;
  lastSuccessAt: Date | null;
  lastError: string | null;
  /** "Sync now" was pressed and that run has not finished yet. */
  syncing: boolean;
  report: Partial<SyncReport> | null;
};

/** A request older than this is assumed lost (worker down), so the UI stops saying "Syncing…". */
const REQUEST_TTL_MS = 5 * 60_000;

export async function getSyncStatus(prisma: PrismaClient, now: Date = new Date()): Promise<SyncStatus> {
  const row = await prisma.syncCursor.findUnique({ where: { job: CURSOR.all } });
  const position = (row?.position as (Partial<SyncReport> & { requestedAt?: string }) | null) ?? null;
  const requestedAt = position?.requestedAt ? new Date(position.requestedAt) : null;
  const syncing =
    requestedAt !== null &&
    now.getTime() - requestedAt.getTime() < REQUEST_TTL_MS &&
    (!row?.lastRunAt || row.lastRunAt.getTime() < requestedAt.getTime());
  return { lastRunAt: row?.lastRunAt ?? null, lastSuccessAt: row?.lastSuccessAt ?? null, lastError: row?.lastError ?? null, syncing, report: position };
}
