/**
 * One sync run. Every 10 minutes (and on "Sync now") the worker:
 *
 *   1. mirrors sequences
 *   2. settles enrollments Apollo never confirmed
 *   3. reconciles contacts' sequence memberships (imports enrollments made in the
 *      Apollo UI, files conflicts for people in two sequences)
 *   4. imports emails: a recent window by due date, then engagement by stat
 *   5. moves stages, suppresses bounces / unsubscribes / "not interested"
 *   6. checks sent emails for opt-out wording and looks for duplicate recipients
 *
 * Each step is isolated: one failing step is reported and the rest still run.
 * The nightly full run does the same over the whole history.
 */
import type { PrismaClient } from "@/generated/prisma/client";
import { ApolloApiError, type ApolloClient } from "@/server/apollo/client";
import { MockApolloClient } from "@/server/apollo/mock-client";
import type { Prisma } from "@/server/db";
import { closeUnsentMessages, recoverPendingEnrollments } from "@/server/dedup/enroll";
import { detectDuplicateRecipients } from "@/server/dedup/reconcile";
import { log } from "@/server/log";
import { parseApolloDate } from "@/server/time";
import { syncContacts, type ContactSyncStats } from "./contacts";
import { CURSOR, readCursor, writeCursor } from "./cursor";
import { deriveProspect } from "./derive";
import { checkOptOutText, emptyPass, linkOrphanMessages, newLookups, newRunState, syncEngagement, syncMessageWindow, type MessagePassStats, type MessageRunState } from "./messages";
import { syncSequences } from "./sequences";

type Deps = { prisma: PrismaClient; apollo: ApolloClient };

export type SyncOptions = {
  now?: Date;
  /** "Sync now": also read the long engagement window. */
  manual?: boolean;
  /** Nightly: the whole history, ignoring cursors. */
  full?: boolean;
  /** Overrides for tests. */
  limits?: Partial<typeof LIMITS>;
};

/**
 * Page budgets. emailer_messages/search and contacts/search share Apollo's general
 * limits (about 2,000 calls a day per endpoint on Basic and Professional), so a
 * 10-minute run must stay small; anything it cuts short is picked up by the nightly run.
 */
export const LIMITS = {
  recentDaysBack: 1,
  recentMaxDaysBack: 14,
  recentMaxPages: 40,
  /** A scheduled email this many days past due that Apollo no longer lists was cancelled, not sent. */
  overdueDays: 3,
  engagementShortDays: 3,
  engagementLongDays: 30,
  engagementMaxPages: 30,
  engagementLongEveryMs: 55 * 60_000,
  contactsMaxPages: 60,
  activitiesPerRun: 20,
  replyTimesPerRun: 20,
  fullHistoryDays: 365,
  fullWindowDays: 30,
  fullMaxPagesPerWindow: 450,
  fullEngagementDays: 90,
  fullEngagementMaxPages: 200,
  fullContactsMaxPages: 500,
};

export type SyncReport = {
  mode: "regular" | "manual" | "full";
  startedAt: string;
  durationMs: number;
  simulatedSends: number | null;
  sequences: { seen: number; created: number } | null;
  recovered: { activated: number; failed: number; stillPending: number } | null;
  contacts: ContactSyncStats | null;
  messages: MessagePassStats | null;
  engagement: (MessagePassStats & { days: number }) | null;
  stageChanges: number;
  suppressed: number;
  conflictsFiled: number;
  optOutMissing: string[];
  truncated: boolean;
  errors: { step: string; error: string }[];
};

function addPass(a: MessagePassStats, b: MessagePassStats): MessagePassStats {
  return { seen: a.seen + b.seen, created: a.created + b.created, updated: a.updated + b.updated, skipped: a.skipped + b.skipped, pages: a.pages + b.pages, truncated: a.truncated || b.truncated };
}

/** Open and click counts exist only on the per-message endpoint, so they are fetched for a few newly opened emails per run. */
async function fillCounts({ prisma, apollo }: Deps, ids: string[], budget: number): Promise<void> {
  for (const id of ids.slice(0, budget)) {
    try {
      const m = (await apollo.getEmailerMessageActivities(id)).emailer_message;
      if (!m) continue;
      const row = await prisma.emailMessage.findUnique({ where: { apolloMessageId: id }, select: { id: true, numOpens: true, numClicks: true } });
      if (!row) continue;
      const numOpens = Math.max(row.numOpens, m.num_opens ?? 0);
      const numClicks = Math.max(row.numClicks, m.num_clicks ?? 0);
      if (numOpens !== row.numOpens || numClicks !== row.numClicks) await prisma.emailMessage.update({ where: { id: row.id }, data: { numOpens, numClicks } });
    } catch (err) {
      // This endpoint needs a master key. Without one the counts stay at "at least 1".
      if (err instanceof ApolloApiError && (err.status === 401 || err.status === 403)) return;
      log.debug("sync.activities_failed", { messageId: id, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

/** The activity feed is the only place a reply's time is reported. */
async function fillReplyTimes({ prisma, apollo }: Deps, replies: MessageRunState["newlyReplied"], budget: number): Promise<void> {
  for (const r of replies.slice(0, budget)) {
    if (!r.contactId) continue;
    try {
      const feed = await apollo.getContactSequenceActivity({ contact_id: r.contactId, ...(r.sequenceId ? { sequence_id: r.sequenceId } : {}) });
      const events = (feed.events ?? []).filter((e) => e.type === "replied");
      const event = events.find((e) => e.emailer_message_id === r.messageId) ?? events[0];
      const at = parseApolloDate(event?.occurred_at);
      if (at) await prisma.emailMessage.updateMany({ where: { apolloMessageId: r.messageId }, data: { repliedAt: at } });
    } catch (err) {
      if (err instanceof ApolloApiError && (err.status === 401 || err.status === 403)) return;
      log.debug("sync.activity_feed_failed", { contactId: r.contactId, error: err instanceof Error ? err.message : String(err) });
    }
  }
}

export async function syncAll(deps: Deps, opts: SyncOptions = {}): Promise<SyncReport> {
  const { prisma, apollo } = deps;
  const now = opts.now ?? new Date();
  const started = Date.now();
  const limits = { ...LIMITS, ...opts.limits };
  const report: SyncReport = {
    mode: opts.full ? "full" : opts.manual ? "manual" : "regular",
    startedAt: now.toISOString(),
    durationMs: 0,
    simulatedSends: null,
    sequences: null,
    recovered: null,
    contacts: null,
    messages: null,
    engagement: null,
    stageChanges: 0,
    suppressed: 0,
    conflictsFiled: 0,
    optOutMissing: [],
    truncated: false,
    errors: [],
  };
  const step = async (name: string, fn: () => Promise<void>) => {
    try {
      await fn();
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      report.errors.push({ step: name, error: error.slice(0, 300) });
      log.error("sync.step_failed", { step: name, error });
    }
  };

  // Mock mode only: let simulated time pass, so enrolled prospects receive their emails.
  if (apollo instanceof MockApolloClient) report.simulatedSends = apollo.tick();

  const state = newRunState();
  const look = newLookups();
  const run = { now, look, state };
  const touched = { prospectIds: state.prospectIds, unsubscribed: new Set<string>() };

  await step("sequences", async () => {
    report.sequences = await syncSequences(deps, now);
  });

  await step("pending enrollments", async () => {
    report.recovered = await recoverPendingEnrollments(prisma, apollo, { olderThanMs: 2 * 60_000, now });
  });

  await step("contacts", async () => {
    const stats = await syncContacts(deps, { full: !!opts.full, maxPages: opts.full ? limits.fullContactsMaxPages : limits.contactsMaxPages, now }, touched);
    report.contacts = stats;
    report.conflictsFiled += stats.conflicts;
    // Only move the cursor forward after a complete pass; a cut-short pass is read again next time.
    if (!stats.truncated && stats.newestUpdatedAt) {
      await writeCursor(prisma, CURSOR.contacts, { ok: true, at: now, position: { updatedAt: stats.newestUpdatedAt } });
    }
  });

  let emailsComplete = false;
  await step("emails", async () => {
    if (opts.full) {
      let total = emptyPass();
      const dayMs = 86_400_000;
      const end = now.getTime() + 30 * dayMs; // scheduled follow-ups lie in the future
      for (let to = end; to > now.getTime() - limits.fullHistoryDays * dayMs; to -= limits.fullWindowDays * dayMs) {
        const pass = await syncMessageWindow(deps, { from: new Date(to - limits.fullWindowDays * dayMs + dayMs), to: new Date(to), mode: "due_at", maxPages: limits.fullMaxPagesPerWindow }, run);
        total = addPass(total, pass);
      }
      report.messages = total;
    } else {
      const dayMs = 86_400_000;
      // Normally yesterday to tomorrow. After downtime the window reaches back to the last good sync.
      const lastGood = (await readCursor(prisma, CURSOR.all))?.lastSuccessAt?.getTime() ?? now.getTime();
      const from = Math.max(Math.min(now.getTime(), lastGood) - limits.recentDaysBack * dayMs, now.getTime() - limits.recentMaxDaysBack * dayMs);
      report.messages = await syncMessageWindow(deps, { from: new Date(from), to: new Date(now.getTime() + dayMs), mode: "due_at", maxPages: limits.recentMaxPages }, run);
    }
    emailsComplete = !report.messages.truncated;
  });

  await step("engagement", async () => {
    const cursor = await readCursor(prisma, CURSOR.engagement);
    const longDue = !cursor?.lastSuccessAt || now.getTime() - cursor.lastSuccessAt.getTime() >= limits.engagementLongEveryMs;
    const long = !!opts.manual || longDue;
    const days = opts.full ? limits.fullEngagementDays : long ? limits.engagementLongDays : limits.engagementShortDays;
    const stats = await syncEngagement(deps, { days, maxPages: opts.full ? limits.fullEngagementMaxPages : limits.engagementMaxPages }, run);
    report.engagement = { ...stats, days };
    if (long || opts.full) await writeCursor(prisma, CURSOR.engagement, { ok: true, at: now });
  });

  await step("link emails", async () => {
    await linkOrphanMessages(prisma);
  });

  await step("ended sequences", async () => {
    // "Long past due" is only trusted when this run read every email in its window.
    await closeUnsentMessages(prisma, { overdueBefore: emailsComplete ? new Date(now.getTime() - limits.overdueDays * 86_400_000) : null });
  });
  await step("open counts", () => fillCounts(deps, [...state.newlyOpened], limits.activitiesPerRun));
  await step("reply times", () => fillReplyTimes(deps, state.newlyReplied, limits.replyTimesPerRun));

  await step("stages", async () => {
    for (const prospectId of touched.prospectIds) {
      const r = await deriveProspect(prisma, prospectId, { unsubscribed: touched.unsubscribed.has(prospectId) });
      if (r.stageChanged) report.stageChanges += 1;
      if (r.suppressed) report.suppressed += 1;
    }
  });

  await step("opt-out check", async () => {
    report.optOutMissing = (await checkOptOutText(prisma, state.sequenceIds)).missing;
  });

  await step("duplicate recipients", async () => {
    report.conflictsFiled += await detectDuplicateRecipients(prisma);
  });

  report.truncated = !!(report.contacts?.truncated || report.messages?.truncated || report.engagement?.truncated);
  report.durationMs = Date.now() - started;

  // Keep a "Sync now" request that arrived while this run was already under way.
  const previous = (await readCursor(prisma, CURSOR.all))?.position as { requestedAt?: string } | null;
  const requestedAt = previous?.requestedAt && previous.requestedAt > report.startedAt ? previous.requestedAt : undefined;
  const ok = report.errors.length === 0;
  const finishedAt = new Date(now.getTime() + report.durationMs);
  await writeCursor(prisma, CURSOR.all, {
    ok,
    at: finishedAt,
    error: report.errors.map((e) => `${e.step}: ${e.error}`).join("; "),
    position: { ...(report as unknown as Record<string, Prisma.InputJsonValue>), ...(requestedAt ? { requestedAt } : {}) },
  });
  if (opts.full) await writeCursor(prisma, CURSOR.full, { ok, at: finishedAt, error: report.errors.map((e) => e.step).join(", ") });

  log.info("sync.done", {
    mode: report.mode,
    durationMs: report.durationMs,
    emails: report.messages ? { seen: report.messages.seen, created: report.messages.created, updated: report.messages.updated, pages: report.messages.pages } : null,
    engagementPages: report.engagement?.pages ?? null,
    contacts: report.contacts ? { seen: report.contacts.seen, imported: report.contacts.imported, pages: report.contacts.pages } : null,
    stageChanges: report.stageChanges,
    suppressed: report.suppressed,
    conflictsFiled: report.conflictsFiled,
    truncated: report.truncated,
    errors: report.errors.length,
  });
  return report;
}
