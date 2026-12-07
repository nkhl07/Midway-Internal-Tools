/**
 * Numbers for the dashboard. Rates count people, not emails: someone who opened
 * two of three emails counts once. Out-of-office auto-replies are not replies.
 */
import type { PrismaClient, ProspectStage } from "@/generated/prisma/client";
import { Prisma } from "@/server/db";

export type DateRange = { from: Date | null; to: Date };

export const RANGES = { "7": "Last 7 days", "30": "Last 30 days", "90": "Last 90 days", all: "All time" } as const;
export type RangeKey = keyof typeof RANGES;

export function parseRange(value: string | string[] | undefined, now: Date): { key: RangeKey; range: DateRange } {
  const v = Array.isArray(value) ? value[0] : value;
  const key: RangeKey = v === "7" || v === "90" || v === "all" ? v : "30";
  return { key, range: { from: key === "all" ? null : new Date(now.getTime() - Number(key) * 86_400_000), to: now } };
}

export type EmailStats = {
  /** Emails sent. */
  emails: number;
  /** Distinct people emailed. */
  people: number;
  opened: number;
  replied: number;
  bounced: number;
  unsubscribed: number;
};
const ZERO: EmailStats = { emails: 0, people: 0, opened: 0, replied: 0, bounced: 0, unsubscribed: 0 };

type Row = { key: string | null; emails: bigint; people: bigint; opened: bigint; replied: bigint; bounced: bigint; unsubscribed: bigint };
const toStats = (r: Row | undefined): EmailStats =>
  r ? { emails: Number(r.emails), people: Number(r.people), opened: Number(r.opened), replied: Number(r.replied), bounced: Number(r.bounced), unsubscribed: Number(r.unsubscribed) } : { ...ZERO };

const GROUP_COLUMN = { sender: Prisma.raw(`"senderUserId"`), sequence: Prisma.raw(`"sequenceId"`), none: Prisma.raw(`NULL::text`) } as const;

async function emailRows(prisma: PrismaClient, range: DateRange, group: keyof typeof GROUP_COLUMN): Promise<Row[]> {
  const col = GROUP_COLUMN[group];
  const from = range.from ?? new Date(0);
  // An email counts in the period it left (or bounced) in.
  return prisma.$queryRaw<Row[]>`
    SELECT ${col} AS "key",
           count(*) AS "emails",
           count(DISTINCT "toEmailNormalized") AS "people",
           count(DISTINCT "toEmailNormalized") FILTER (WHERE "numOpens" > 0 OR "openedAt" IS NOT NULL) AS "opened",
           count(DISTINCT "toEmailNormalized") FILTER (WHERE "repliedAt" IS NOT NULL AND coalesce("replyClass", '') <> 'out_of_office') AS "replied",
           count(DISTINCT "toEmailNormalized") FILTER (WHERE "status" IN ('BOUNCED', 'SPAM_BLOCKED') OR "bouncedAt" IS NOT NULL) AS "bounced",
           count(DISTINCT "toEmailNormalized") FILTER (WHERE "unsubscribedAt" IS NOT NULL) AS "unsubscribed"
    FROM "EmailMessage"
    WHERE coalesce("sentAt", "bouncedAt") >= ${from} AND coalesce("sentAt", "bouncedAt") < ${range.to}
    GROUP BY 1`;
}

export async function emailStats(prisma: PrismaClient, range: DateRange): Promise<EmailStats> {
  return toStats((await emailRows(prisma, range, "none"))[0]);
}

/** Keyed by member id or sequence id; emails not attributed to one are under "". */
export async function emailStatsBy(prisma: PrismaClient, range: DateRange, group: "sender" | "sequence"): Promise<Map<string, EmailStats>> {
  return new Map((await emailRows(prisma, range, group)).map((r) => [r.key ?? "", toStats(r)]));
}

/** Emails sent per calendar day in the given time zone, oldest first, with empty days filled in. */
export async function emailsPerDay(prisma: PrismaClient, range: { from: Date; to: Date }, timeZone: string): Promise<{ day: string; sent: number }[]> {
  const rows = await prisma.$queryRaw<{ day: string; sent: bigint }[]>`
    SELECT to_char(("sentAt" AT TIME ZONE 'UTC') AT TIME ZONE ${timeZone}, 'YYYY-MM-DD') AS "day", count(*) AS "sent"
    FROM "EmailMessage"
    WHERE "sentAt" >= ${range.from} AND "sentAt" < ${range.to}
    GROUP BY 1`;
  const byDay = new Map(rows.map((r) => [r.day, Number(r.sent)]));
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const out: { day: string; sent: number }[] = [];
  const seen = new Set<string>();
  for (let t = range.from.getTime(); ; t += 86_400_000) {
    const day = fmt.format(new Date(Math.min(t, range.to.getTime())));
    if (!seen.has(day)) {
      seen.add(day);
      out.push({ day, sent: byDay.get(day) ?? 0 });
    }
    if (t >= range.to.getTime()) break;
  }
  return out;
}

export const OUTCOME_STAGES = ["REPLIED", "INTERESTED", "MEETING_BOOKED", "PROPOSAL_SENT", "WON", "LOST"] as const satisfies readonly ProspectStage[];
export type OutcomeStage = (typeof OUTCOME_STAGES)[number];
export type Outcomes = Record<OutcomeStage, number>;
const noOutcomes = (): Outcomes => ({ REPLIED: 0, INTERESTED: 0, MEETING_BOOKED: 0, PROPOSAL_SENT: 0, WON: 0, LOST: 0 });

/**
 * People who reached each outcome stage in the period (counted once per stage),
 * in total (key "") and per owner.
 */
export async function outcomes(prisma: PrismaClient, range: DateRange): Promise<Map<string, Outcomes>> {
  const from = range.from ?? new Date(0);
  const rows = await prisma.$queryRaw<{ owner: string | null; stage: OutcomeStage; people: bigint }[]>`
    SELECT p."ownerUserId" AS "owner", e."toStage" AS "stage", count(DISTINCT e."prospectId") AS "people"
    FROM "ProspectStageEvent" e
    JOIN "Prospect" p ON p."id" = e."prospectId"
    WHERE e."createdAt" >= ${from} AND e."createdAt" < ${range.to}
      AND e."toStage"::text IN (${Prisma.join([...OUTCOME_STAGES])})
    GROUP BY 1, 2`;
  const out = new Map<string, Outcomes>([["", noOutcomes()]]);
  for (const r of rows) {
    const n = Number(r.people);
    out.get("")![r.stage] += n;
    if (r.owner) {
      if (!out.has(r.owner)) out.set(r.owner, noOutcomes());
      out.get(r.owner)![r.stage] += n;
    }
  }
  return out;
}

/** Enrollments started in the period (failed ones excluded), per sender and per sequence. */
export async function enrollmentCounts(prisma: PrismaClient, range: DateRange): Promise<{ total: number; bySender: Map<string, number>; bySequence: Map<string, number> }> {
  const where = { status: { not: "FAILED" as const }, createdAt: { ...(range.from ? { gte: range.from } : {}), lt: range.to } };
  const [bySender, bySequence] = await Promise.all([
    prisma.enrollment.groupBy({ by: ["senderUserId"], where, _count: { _all: true } }),
    prisma.enrollment.groupBy({ by: ["sequenceId"], where, _count: { _all: true } }),
  ]);
  return {
    total: bySequence.reduce((a, r) => a + r._count._all, 0),
    bySender: new Map(bySender.map((r) => [r.senderUserId ?? "", r._count._all])),
    bySequence: new Map(bySequence.map((r) => [r.sequenceId, r._count._all])),
  };
}

export async function creditsUsed(prisma: PrismaClient, range: DateRange): Promise<number> {
  const sum = await prisma.creditLedger.aggregate({ _sum: { creditsUsed: true }, where: { createdAt: { ...(range.from ? { gte: range.from } : {}), lt: range.to } } });
  return Number(sum._sum.creditsUsed ?? 0);
}

/** part / whole as a fraction, or null when there is nothing to divide by. */
export const rate = (part: number, whole: number): number | null => (whole > 0 ? part / whole : null);
