/**
 * Reads Apollo contacts, most recently updated first, and reconciles each one's
 * sequence memberships with our Enrollment rows. This is where enrollments made
 * directly in the Apollo UI are imported and where a person sitting in two
 * sequences is caught.
 */
import type { PrismaClient } from "@/generated/prisma/client";
import type { ApolloClient } from "@/server/apollo/client";
import { reconcileContact } from "@/server/dedup/reconcile";
import { parseApolloDate } from "@/server/time";
import { CURSOR, readCursor } from "./cursor";

export type ContactSyncStats = {
  pages: number;
  seen: number;
  inSequences: number;
  updated: number;
  imported: number;
  conflicts: number;
  skipped: number;
  truncated: boolean;
  /** Newest contact.updated_at seen; the next incremental run stops when it reaches this. */
  newestUpdatedAt: string | null;
};

/** Re-read this much before the cursor, in case Apollo's clock and ours disagree. */
const OVERLAP_MS = 15 * 60_000;

export async function syncContacts(
  deps: { prisma: PrismaClient; apollo: ApolloClient },
  opts: { full: boolean; maxPages: number; now: Date },
  touched: { prospectIds: Set<string>; unsubscribed: Set<string> },
): Promise<ContactSyncStats> {
  const { prisma, apollo } = deps;
  const cursor = await readCursor(prisma, CURSOR.contacts);
  const since = !opts.full ? parseApolloDate((cursor?.position as { updatedAt?: string } | null)?.updatedAt) : null;
  const stopBefore = since ? since.getTime() - OVERLAP_MS : null;
  const stats: ContactSyncStats = { pages: 0, seen: 0, inSequences: 0, updated: 0, imported: 0, conflicts: 0, skipped: 0, truncated: false, newestUpdatedAt: null };

  pages: for (let page = 1; ; page++) {
    if (page > opts.maxPages) {
      stats.truncated = true;
      break;
    }
    const res = await apollo.searchContacts({ sort_by_field: "contact_updated_at", sort_ascending: false, page, per_page: 100 });
    stats.pages += 1;
    const rows = res.contacts ?? [];
    for (const contact of rows) {
      const updatedAt = parseApolloDate(contact.updated_at);
      if (stopBefore !== null && updatedAt && updatedAt.getTime() < stopBefore) break pages;
      stats.seen += 1;
      if (contact.updated_at && (!stats.newestUpdatedAt || contact.updated_at > stats.newestUpdatedAt)) stats.newestUpdatedAt = contact.updated_at;

      const inSequence = (contact.contact_campaign_statuses ?? []).length > 0;
      if (inSequence) {
        stats.inSequences += 1;
        const r = await reconcileContact(prisma, contact, opts.now);
        stats.updated += r.updated;
        stats.imported += r.imported;
        stats.conflicts += r.conflicts;
        stats.skipped += r.skipped;
      }
      if (inSequence || contact.email_unsubscribed) {
        const prospect = await prisma.prospect.findUnique({ where: { apolloContactId: contact.id }, select: { id: true } });
        if (prospect) {
          touched.prospectIds.add(prospect.id);
          if (contact.email_unsubscribed) touched.unsubscribed.add(prospect.id);
        }
      }
    }
    const totalPages = res.pagination?.total_pages;
    if (rows.length === 0 || (typeof totalPages === "number" ? page >= totalPages : rows.length < 100)) break;
  }
  return stats;
}
