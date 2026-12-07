import type { PrismaClient } from "@/generated/prisma/client";
import type { ApolloClient } from "@/server/apollo/client";
import type { Prisma } from "@/server/db";

/** Mirror Apollo's sequences (name, active, archived, step count). 0 credits, 1 call per 100 sequences. */
export async function syncSequences({ prisma, apollo }: { prisma: PrismaClient; apollo: ApolloClient }, now: Date = new Date()): Promise<{ seen: number; created: number }> {
  let seen = 0;
  let created = 0;
  for (let page = 1; page <= 50; page++) {
    const res = await apollo.searchSequences({ page, per_page: 100 });
    const rows = res.emailer_campaigns ?? [];
    for (const s of rows) {
      seen += 1;
      const data = {
        name: s.name?.trim() || "Untitled sequence",
        active: s.active ?? false,
        archived: s.archived ?? false,
        numSteps: s.num_steps ?? null,
        apolloOwnerId: s.user_id ?? null,
        lastSyncedAt: now,
        raw: s as Prisma.InputJsonValue,
      };
      const existing = await prisma.sequence.findUnique({ where: { apolloSequenceId: s.id }, select: { id: true } });
      if (existing) await prisma.sequence.update({ where: { id: existing.id }, data });
      else {
        await prisma.sequence.create({ data: { apolloSequenceId: s.id, ...data } });
        created += 1;
      }
    }
    const totalPages = res.pagination?.total_pages ?? 1;
    if (rows.length === 0 || page >= totalPages) break;
  }
  return { seen, created };
}
