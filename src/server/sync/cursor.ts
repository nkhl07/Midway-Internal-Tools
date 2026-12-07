import type { PrismaClient } from "@/generated/prisma/client";
import type { Prisma } from "@/server/db";

/** Names of the SyncCursor rows. */
export const CURSOR = {
  all: "sync:all",
  full: "sync:full",
  contacts: "sync:contacts",
  engagement: "sync:engagement",
  directory: "apollo:directory",
  usage: "apollo:usage",
} as const;

export async function readCursor(prisma: PrismaClient, job: string) {
  return prisma.syncCursor.findUnique({ where: { job } });
}

export async function writeCursor(
  prisma: PrismaClient,
  job: string,
  data: { ok: boolean; at: Date; error?: string | null; position?: Prisma.InputJsonValue },
): Promise<void> {
  const fields = {
    lastRunAt: data.at,
    ...(data.ok ? { lastSuccessAt: data.at } : {}),
    lastError: data.ok ? null : (data.error ?? "failed").slice(0, 1000),
    ...(data.position !== undefined ? { position: data.position } : {}),
  };
  await prisma.syncCursor.upsert({ where: { job }, create: { job, ...fields }, update: fields });
}

/** "Sync now" was pressed: remembered so pages can show "Syncing…" until the run ends. */
export async function markSyncRequested(prisma: PrismaClient, at: Date): Promise<void> {
  const existing = await prisma.syncCursor.findUnique({ where: { job: CURSOR.all } });
  const position = { ...((existing?.position as Record<string, unknown> | null) ?? {}), requestedAt: at.toISOString() };
  await prisma.syncCursor.upsert({ where: { job: CURSOR.all }, create: { job: CURSOR.all, position }, update: { position } });
}
