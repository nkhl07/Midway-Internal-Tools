/**
 * Imports Apollo's outreach emails (emailer_messages) into EmailMessage.
 *
 * Apollo offers no "changed since" filter, only a date range to the day and a
 * set of stat filters, so the sync reads rolling windows (see docs/apollo-notes.md
 * section 5). Search records carry no open or click counts; an email is known to
 * be opened because it came back from a search filtered on the "opened" stat.
 */
import type { MessageStatus, PrismaClient } from "@/generated/prisma/client";
import type { ApolloClient, EmailerMessageSearchParams, MessageStat } from "@/server/apollo/client";
import type { ApolloEmailerMessage } from "@/server/apollo/schemas";
import type { Prisma } from "@/server/db";
import { looksLikeEmail, normalizeEmail } from "@/server/dedup/normalize";
import { log } from "@/server/log";
import { parseApolloDate, toApolloDate } from "@/server/time";

export type MessageFlags = { opened?: boolean; clicked?: boolean; unsubscribed?: boolean };

export type MessagePassStats = { seen: number; created: number; updated: number; skipped: number; pages: number; truncated: boolean };
export const emptyPass = (): MessagePassStats => ({ seen: 0, created: 0, updated: 0, skipped: 0, pages: 0, truncated: false });

/** Collected across the passes of one sync run. */
export type MessageRunState = {
  prospectIds: Set<string>;
  sequenceIds: Set<string>;
  /** Apollo message ids first seen as opened in this run (candidates for an /activities call). */
  newlyOpened: Set<string>;
  /** [apollo message id, apollo contact id, apollo sequence id] of replies first seen in this run. */
  newlyReplied: { messageId: string; contactId: string | null; sequenceId: string | null }[];
  unknownStatuses: Set<string>;
};
export const newRunState = (): MessageRunState => ({ prospectIds: new Set(), sequenceIds: new Set(), newlyOpened: new Set(), newlyReplied: [], unknownStatuses: new Set() });

const unknownStatusLogged = new Set<string>();

export function mapMessageStatus(m: Pick<ApolloEmailerMessage, "status" | "bounce" | "spam_blocked" | "completed_at" | "not_sent_reason" | "failed_at">): MessageStatus {
  if (m.bounce) return "BOUNCED";
  if (m.spam_blocked) return "SPAM_BLOCKED";
  const s = (m.status ?? "").toLowerCase();
  if (["completed", "delivered", "sent"].includes(s)) return "SENT";
  if (["scheduled", "pending", "queued"].includes(s)) return "SCHEDULED";
  if (["drafted", "draft"].includes(s)) return "DRAFTED";
  if (["not_sent", "skipped", "cancelled", "canceled"].includes(s) || (m.not_sent_reason && !m.completed_at)) return "NOT_SENT";
  if (["failed", "failed_other", "error"].includes(s) || m.failed_at) return "FAILED";
  if (m.completed_at) return "SENT";
  return "UNKNOWN";
}

/** Wording that tells a recipient how to stop the emails. Used for the CAN-SPAM opt-out warning. */
const OPT_OUT = /unsubscribe|opt[\s-]?out|stop (receiving|hearing|getting)|no longer (wish|want)|rather not hear|(remove|take) (me|you) (from|off)|don[’']?t want to (hear|receive)|won[’']?t email you again/i;
export function hasOptOutText(body: string | null | undefined): boolean {
  return !!body && OPT_OUT.test(body);
}

type Lookups = {
  sequence: Map<string, string>;
  user: Map<string, string | null>;
  mailbox: Map<string, { userId: string; emailAddress: string } | null>;
};
export const newLookups = (): Lookups => ({ sequence: new Map(), user: new Map(), mailbox: new Map() });

async function sequenceId(prisma: PrismaClient, look: Lookups, apolloSequenceId: string): Promise<string> {
  const hit = look.sequence.get(apolloSequenceId);
  if (hit) return hit;
  await prisma.sequence.createMany({ data: [{ apolloSequenceId, name: "Unknown sequence (not synced yet)" }], skipDuplicates: true });
  const row = await prisma.sequence.findUniqueOrThrow({ where: { apolloSequenceId }, select: { id: true } });
  look.sequence.set(apolloSequenceId, row.id);
  return row.id;
}
async function userId(prisma: PrismaClient, look: Lookups, apolloUserId: string): Promise<string | null> {
  if (look.user.has(apolloUserId)) return look.user.get(apolloUserId) ?? null;
  const row = await prisma.user.findUnique({ where: { apolloUserId }, select: { id: true } });
  look.user.set(apolloUserId, row?.id ?? null);
  return row?.id ?? null;
}
async function mailbox(prisma: PrismaClient, look: Lookups, apolloEmailAccountId: string) {
  if (look.mailbox.has(apolloEmailAccountId)) return look.mailbox.get(apolloEmailAccountId) ?? null;
  const row = await prisma.mailbox.findUnique({ where: { apolloEmailAccountId }, select: { userId: true, emailAddress: true } });
  look.mailbox.set(apolloEmailAccountId, row);
  return row;
}

type Ctx = { prisma: PrismaClient; now: Date; look: Lookups; state: MessageRunState; steps: Map<string, number> };

/** Insert or update one email. Returns what happened. */
export async function upsertMessage(ctx: Ctx, m: ApolloEmailerMessage, flags: MessageFlags = {}): Promise<"created" | "updated" | "unchanged" | "skipped"> {
  const { prisma, now, look, state } = ctx;
  const existing = await prisma.emailMessage.findUnique({ where: { apolloMessageId: m.id } });

  const prospect =
    (m.contact_id ? await prisma.prospect.findUnique({ where: { apolloContactId: m.contact_id }, include: { enrollment: true } }) : null) ??
    (m.to_email && looksLikeEmail(m.to_email) ? await prisma.prospect.findUnique({ where: { emailNormalized: normalizeEmail(m.to_email) }, include: { enrollment: true } }) : null);
  const toEmail = (m.to_email && looksLikeEmail(m.to_email) ? m.to_email.trim() : null) ?? existing?.toEmail ?? prospect?.email ?? null;
  if (!toEmail) return "skipped"; // no address to record it against

  const seqId = m.emailer_campaign_id ? await sequenceId(prisma, look, m.emailer_campaign_id) : (existing?.sequenceId ?? null);
  const box = m.email_account_id ? await mailbox(prisma, look, m.email_account_id) : null;
  const sender = (m.user_id ? await userId(prisma, look, m.user_id) : null) ?? box?.userId ?? existing?.senderUserId ?? null;
  const status = mapMessageStatus(m);
  if (status === "UNKNOWN" && m.status && !unknownStatusLogged.has(m.status)) {
    unknownStatusLogged.add(m.status);
    log.warn("sync.unknown_message_status", { status: m.status });
  }
  if (status === "UNKNOWN" && m.status) state.unknownStatuses.add(m.status);

  const replied = m.replied === true || (!!m.reply_class && m.reply_class !== "none_of_the_above");
  const bounced = status === "BOUNCED" || status === "SPAM_BLOCKED";
  const opened = flags.opened === true || flags.clicked === true || (m.num_opens ?? 0) > 0;
  const clicked = flags.clicked === true || (m.num_clicks ?? 0) > 0;
  const unsubscribed = flags.unsubscribed === true || m.reply_class === "unsubscribe";

  const fields = {
    enrollmentId: prospect?.enrollment && prospect.enrollment.sequenceId === seqId ? prospect.enrollment.id : (existing?.enrollmentId ?? null),
    prospectId: prospect?.id ?? existing?.prospectId ?? null,
    sequenceId: seqId,
    apolloContactId: m.contact_id ?? existing?.apolloContactId ?? null,
    toEmail,
    toEmailNormalized: normalizeEmail(toEmail),
    fromEmail: m.from_email ?? box?.emailAddress ?? existing?.fromEmail ?? null,
    senderUserId: sender,
    stepNumber: m.campaign_position ?? (m.emailer_step_id ? ctx.steps.get(m.emailer_step_id) : undefined) ?? existing?.stepNumber ?? null,
    subject: m.subject ?? existing?.subject ?? null,
    status,
    apolloStatus: m.status ?? null,
    notSentReason: m.not_sent_reason ?? m.failure_reason ?? null,
    replyClass: m.reply_class ?? existing?.replyClass ?? null,
    numOpens: Math.max(existing?.numOpens ?? 0, m.num_opens ?? 0, opened ? 1 : 0),
    numClicks: Math.max(existing?.numClicks ?? 0, m.num_clicks ?? 0, clicked ? 1 : 0),
    scheduledAt: parseApolloDate(m.due_at) ?? existing?.scheduledAt ?? null,
    sentAt: parseApolloDate(m.completed_at) ?? existing?.sentAt ?? null,
    // Apollo gives no timestamp for these events: the first sync that sees one stamps it.
    openedAt: existing?.openedAt ?? (opened ? now : null),
    clickedAt: existing?.clickedAt ?? (clicked ? now : null),
    repliedAt: existing?.repliedAt ?? (replied ? now : null),
    bouncedAt: existing?.bouncedAt ?? (bounced ? (parseApolloDate(m.failed_at) ?? parseApolloDate(m.completed_at) ?? now) : null),
    unsubscribedAt: existing?.unsubscribedAt ?? (unsubscribed ? now : null),
  };

  const track = () => {
    if (fields.prospectId) state.prospectIds.add(fields.prospectId);
    if (fields.sequenceId) state.sequenceIds.add(fields.sequenceId);
    if (opened && !existing?.openedAt) state.newlyOpened.add(m.id);
    if (replied && !existing?.repliedAt) state.newlyReplied.push({ messageId: m.id, contactId: m.contact_id ?? null, sequenceId: m.emailer_campaign_id ?? null });
  };

  if (!existing) {
    // Two overlapping passes may see the same new email; the unique id settles it.
    const res = await prisma.emailMessage.createMany({ data: [{ apolloMessageId: m.id, ...fields, raw: m as Prisma.InputJsonValue }], skipDuplicates: true });
    if (res.count === 1) {
      track();
      return "created";
    }
    return upsertMessage(ctx, m, flags);
  }
  const changed = (Object.keys(fields) as (keyof typeof fields)[]).some((k) => {
    const a = existing[k];
    const b = fields[k];
    return a instanceof Date || b instanceof Date ? (a as Date | null)?.getTime() !== (b as Date | null)?.getTime() : a !== b;
  });
  if (!changed) return "unchanged";
  // Keep the richest copy of the Apollo record: the search record has the body, /activities has the counts.
  const raw = { ...((existing.raw as Record<string, unknown> | null) ?? {}), ...m } as Prisma.InputJsonValue;
  await prisma.emailMessage.update({ where: { id: existing.id }, data: { ...fields, raw } });
  track();
  return "updated";
}

export type MessageWindow = {
  from: Date;
  to: Date;
  mode: "due_at" | "completed_at";
  stats?: MessageStat[];
  replyClasses?: string[];
  flags?: MessageFlags;
  /** Stop after this many pages and report the pass as truncated. */
  maxPages: number;
};

/** Read one window of emailer_messages/search and upsert everything in it. */
export async function syncMessageWindow(
  deps: { prisma: PrismaClient; apollo: ApolloClient },
  w: MessageWindow,
  run: { now: Date; look: Lookups; state: MessageRunState },
): Promise<MessagePassStats> {
  const out = emptyPass();
  const base: EmailerMessageSearchParams = {
    emailer_message_date_range_mode: w.mode,
    emailer_message_date_range_min: toApolloDate(w.from),
    emailer_message_date_range_max: toApolloDate(w.to),
    ...(w.stats ? { emailer_message_stats: w.stats } : {}),
    ...(w.replyClasses ? { emailer_message_reply_classes: w.replyClasses } : {}),
    per_page: 100,
  };
  for (let page = 1; ; page++) {
    if (page > w.maxPages) {
      out.truncated = true;
      break;
    }
    const res = await deps.apollo.searchEmailerMessages({ ...base, page });
    out.pages += 1;
    const rows = res.emailer_messages ?? [];
    const steps = new Map<string, number>();
    for (const s of res.emailer_steps ?? []) if (typeof s.position === "number") steps.set(s.id, s.position);
    for (const m of rows) {
      out.seen += 1;
      const r = await upsertMessage({ prisma: deps.prisma, now: run.now, look: run.look, state: run.state, steps }, m, w.flags);
      if (r === "created") out.created += 1;
      else if (r === "updated") out.updated += 1;
      else if (r === "skipped") out.skipped += 1;
    }
    const totalPages = res.pagination?.total_pages;
    if (rows.length === 0 || (typeof totalPages === "number" ? page >= totalPages : rows.length < 100)) break;
  }
  return out;
}

/**
 * Engagement on emails sent in the last `days` days. One search per stat, because
 * a search record does not say which stat it matched.
 */
export async function syncEngagement(
  deps: { prisma: PrismaClient; apollo: ApolloClient },
  opts: { days: number; maxPages: number },
  run: { now: Date; look: Lookups; state: MessageRunState },
): Promise<MessagePassStats> {
  const from = new Date(run.now.getTime() - opts.days * 86_400_000);
  const to = new Date(run.now.getTime() + 86_400_000);
  const passes: Pick<MessageWindow, "stats" | "replyClasses" | "flags">[] = [
    { stats: ["opened"], flags: { opened: true } },
    { stats: ["clicked"], flags: { clicked: true } },
    { stats: ["unsubscribed"], flags: { unsubscribed: true } },
    { stats: ["bounced", "spam_blocked"] },
    { replyClasses: ["willing_to_meet", "follow_up_question", "person_referral", "out_of_office", "already_left_company_or_not_right_person", "not_interested", "unsubscribe", "none_of_the_above"] },
  ];
  const total = emptyPass();
  for (const p of passes) {
    const r = await syncMessageWindow(deps, { from, to, mode: "completed_at", maxPages: opts.maxPages, ...p }, run);
    total.seen += r.seen;
    total.created += r.created;
    total.updated += r.updated;
    total.skipped += r.skipped;
    total.pages += r.pages;
    total.truncated ||= r.truncated;
  }
  return total;
}

/** Messages created before their prospect was known get linked once the prospect exists. */
export async function linkOrphanMessages(prisma: PrismaClient): Promise<number> {
  const linked = await prisma.$executeRaw`
    UPDATE "EmailMessage" m
       SET "prospectId" = p."id"
      FROM "Prospect" p
     WHERE m."prospectId" IS NULL
       AND ((m."apolloContactId" IS NOT NULL AND p."apolloContactId" = m."apolloContactId") OR p."emailNormalized" = m."toEmailNormalized")`;
  await prisma.$executeRaw`
    UPDATE "EmailMessage" m
       SET "enrollmentId" = e."id"
      FROM "Enrollment" e
     WHERE m."enrollmentId" IS NULL AND m."prospectId" = e."prospectId" AND m."sequenceId" = e."sequenceId"`;
  return linked;
}

/**
 * CAN-SPAM check on what was actually sent: a sequence passes when its most
 * recent sent emails all carry opt-out wording. Null when there is nothing to check.
 */
export async function checkOptOutText(prisma: PrismaClient, sequenceIds: Iterable<string>): Promise<{ checked: number; missing: string[] }> {
  let checked = 0;
  const missing: string[] = [];
  for (const id of sequenceIds) {
    const recent = await prisma.emailMessage.findMany({ where: { sequenceId: id, sentAt: { not: null } }, orderBy: { sentAt: "desc" }, take: 5, select: { raw: true } });
    const bodies = recent.map((m) => (m.raw as { body_text?: unknown } | null)?.body_text).filter((b): b is string => typeof b === "string" && b.length > 0);
    if (bodies.length === 0) continue;
    const ok = bodies.every(hasOptOutText);
    checked += 1;
    const seq = await prisma.sequence.update({ where: { id }, data: { hasOptOutText: ok }, select: { name: true } });
    if (!ok) missing.push(seq.name);
  }
  return { checked, missing };
}
