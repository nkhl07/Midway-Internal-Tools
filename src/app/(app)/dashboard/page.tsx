import { TriangleAlert } from "lucide-react";
import Link from "next/link";
import type { ReactNode } from "react";
import { ExportCsvButton } from "@/components/export-csv-button";
import { PageHeader } from "@/components/page-header";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatNumber, formatPercent } from "@/lib/format";
import { EXIT_STAGES, STAGE_LABEL, STAGE_ORDER, type Stage } from "@/lib/stages";
import { requireUser } from "@/server/auth/session";
import { creditsUsed, emailsPerDay, emailStats, emailStatsBy, enrollmentCounts, outcomes, parseRange, RANGES, rate, type EmailStats, type RangeKey } from "@/server/dashboard/metrics";
import { prisma } from "@/server/db";
import { mailboxUsageToday } from "@/server/dedup/gate";
import { getEnv } from "@/server/env";
import { getRules } from "@/server/settings";
import { getCreditSnapshot, leadCreditsLeft } from "@/server/sync/usage";
import { BarList, ColumnChart, type ColumnPoint } from "./charts";

export const metadata = { title: "Dashboard" };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-12-03" → "Dec 3". The day is already in the club's time zone, so no Date maths. */
const dayLabel = (day: string) => `${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}`;

const NO_STATS: EmailStats = { emails: 0, people: 0, opened: 0, replied: 0, bounced: 0, unsubscribed: 0 };
const pct = (part: number, whole: number, digits = 0) => formatPercent(part, whole, digits);

function Tile({ label, value, detail, warning }: { label: string; value: string; detail?: ReactNode; warning?: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-xl bg-card p-4 ring-1 ring-foreground/10">
      <div className="text-sm text-muted-foreground">{label}</div>
      <div className="text-2xl font-semibold tracking-tight">{value}</div>
      {warning ? (
        <div className="flex items-center gap-1 text-xs font-medium text-amber-700 dark:text-amber-400">
          <TriangleAlert className="size-3.5" aria-hidden />
          {warning}
        </div>
      ) : detail ? (
        <div className="text-xs text-muted-foreground">{detail}</div>
      ) : null}
    </div>
  );
}

/** Today's new contacts against the daily cap. */
function CapMeter({ used, cap }: { used: number; cap: number }) {
  const full = used >= cap;
  return (
    <div className="flex items-center justify-end gap-2">
      <div role="meter" aria-label="New contacts today against the daily cap" aria-valuemin={0} aria-valuemax={cap} aria-valuenow={Math.min(used, cap)} className="h-2 w-20 overflow-hidden rounded-full bg-viz/20">
        <div className="h-full rounded-full bg-viz" style={{ width: `${Math.min(100, (used / cap) * 100)}%` }} />
      </div>
      <span className="w-20 text-left text-xs tabular-nums">
        {formatNumber(used)} of {formatNumber(cap)}
        {full ? <span className="font-medium"> · full</span> : null}
      </span>
    </div>
  );
}

function Warn({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-700 dark:text-amber-400">
      <TriangleAlert className="size-3.5" aria-hidden />
      {children}
    </span>
  );
}

export default async function DashboardPage(props: PageProps<"/dashboard">) {
  await requireUser();
  const sp = await props.searchParams;
  const now = new Date();
  const { key, range } = parseRange(sp.range, now);
  const tz = getEnv().capTimezone;

  const [rules, stats, bySender, bySequence, outs, enrolled, credits, snapshot, stageGroups, members, sequences, firstEmail] = await Promise.all([
    getRules(prisma),
    emailStats(prisma, range),
    emailStatsBy(prisma, range, "sender"),
    emailStatsBy(prisma, range, "sequence"),
    outcomes(prisma, range),
    enrollmentCounts(prisma, range),
    creditsUsed(prisma, range),
    getCreditSnapshot(prisma),
    prisma.prospect.groupBy({ by: ["stage"], _count: { _all: true } }),
    prisma.user.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, active: true, mailboxes: { where: { active: true }, select: { id: true, dailyNewContactCap: true } } } }),
    prisma.sequence.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, active: true, archived: true, hasOptOutText: true } }),
    range.from ? null : prisma.emailMessage.findFirst({ where: { sentAt: { not: null } }, orderBy: { sentAt: "asc" }, select: { sentAt: true } }),
  ]);

  // Emails over time: one column a day, or a week once the period is too long to read by day.
  const chartFrom = range.from ?? firstEmail?.sentAt ?? new Date(now.getTime() - 30 * 86_400_000);
  const days = await emailsPerDay(prisma, { from: chartFrom, to: now }, tz);
  const weekly = days.length > 92;
  const series: ColumnPoint[] = weekly
    ? Array.from({ length: Math.ceil(days.length / 7) }, (_, w) => {
        const chunk = days.slice(w * 7, w * 7 + 7);
        return { key: chunk[0]!.day, label: `Week of ${dayLabel(chunk[0]!.day)}`, value: chunk.reduce((a, d) => a + d.sent, 0) };
      })
    : days.map((d) => ({ key: d.day, label: dayLabel(d.day), value: d.sent }));

  // Today's cap use, per member, over their active mailboxes.
  const capUse = new Map<string, { used: number; cap: number }>();
  await Promise.all(
    members.map(async (m) => {
      if (m.mailboxes.length === 0) return;
      const used = await Promise.all(m.mailboxes.map((b) => mailboxUsageToday(prisma, b.id, now, tz)));
      capUse.set(m.id, { used: used.reduce((a, u) => a + u.used, 0), cap: m.mailboxes.reduce((a, b) => a + b.dailyNewContactCap, 0) });
    }),
  );

  const total = outs.get("")!;
  const bounceTooHigh = (e: EmailStats) => (rate(e.bounced, e.people) ?? 0) > rules.bounceRateWarning;
  const bounceHigh = bounceTooHigh(stats);
  const warnAt = `${+(rules.bounceRateWarning * 100).toFixed(1)}%`;
  const creditsLeft = leadCreditsLeft(snapshot);

  const stageCount = new Map(stageGroups.map((g) => [g.stage as Stage, g._count._all]));
  const stageRow = (s: Stage) => ({ key: s, label: STAGE_LABEL[s], value: stageCount.get(s) ?? 0, href: `/pipeline?view=table&stage=${s}` });
  const mainStages = STAGE_ORDER.filter((s) => !EXIT_STAGES.includes(s)).map(stageRow);
  const exitStages = EXIT_STAGES.map(stageRow);
  const everyone = [...stageCount.values()].reduce((a, b) => a + b, 0);
  const stageMax = Math.max(0, ...stageCount.values());

  const memberRows = [
    ...members.map((m) => ({ id: m.id, name: m.name, active: m.active })),
    // Emails Apollo sent from a mailbox no member is mapped to.
    ...(bySender.has("") ? [{ id: "", name: "Mailbox not mapped to a member", active: true }] : []),
  ]
    .map((m) => ({ ...m, s: bySender.get(m.id) ?? NO_STATS, o: m.id ? outs.get(m.id) : undefined, enrolled: enrolled.bySender.get(m.id) ?? 0, cap: capUse.get(m.id) }))
    .filter((m) => m.active || m.s.emails > 0 || m.enrolled > 0);

  const sequenceRows = sequences
    .map((q) => ({ ...q, s: bySequence.get(q.id) ?? NO_STATS, enrolled: enrolled.bySequence.get(q.id) ?? 0 }))
    .filter((q) => (q.active && !q.archived) || q.s.emails > 0 || q.enrolled > 0);
  const noOptOut = sequenceRows.filter((q) => q.hasOptOutText === false && !q.archived);

  const rangeText = key === "all" ? "so far" : `in the ${RANGES[key].toLowerCase()}`;

  return (
    <>
      <PageHeader title="Dashboard" description="What the club has sent and what came back. Rates count people, not emails, and leave out out-of-office replies." />

      <div className="flex flex-col gap-6">
        <nav aria-label="Period" className="flex flex-wrap items-center gap-1">
          {(Object.keys(RANGES) as RangeKey[]).map((k) => (
            <Button key={k} asChild size="sm" variant={k === key ? "secondary" : "ghost"}>
              <Link href={k === "30" ? "/dashboard" : `/dashboard?range=${k}`} aria-current={k === key ? "page" : undefined}>
                {RANGES[k]}
              </Link>
            </Button>
          ))}
        </nav>

        {bounceHigh ? (
          <Alert variant="destructive">
            <TriangleAlert />
            <AlertTitle>
              Bounce rate is {pct(stats.bounced, stats.people, 1)}, above the {warnAt} warning level
            </AlertTitle>
            <AlertDescription>
              {formatNumber(stats.bounced)} of {formatNumber(stats.people)} people emailed {rangeText} bounced. High bounce rates hurt every member&apos;s deliverability. Enroll only addresses Apollo has verified, and slow down until the rate drops.
            </AlertDescription>
          </Alert>
        ) : null}
        {noOptOut.length > 0 ? (
          <Alert>
            <TriangleAlert />
            <AlertTitle>{noOptOut.length === 1 ? "1 sequence has no opt-out wording" : `${noOptOut.length} sequences have no opt-out wording`}</AlertTitle>
            <AlertDescription>The sync found no unsubscribe or opt-out line in recent emails from: {noOptOut.map((q) => q.name).join(", ")}. Add one to the templates in Apollo before enrolling more people.</AlertDescription>
          </Alert>
        ) : null}

        <section aria-label="Totals" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Tile label="Emails sent" value={formatNumber(stats.emails)} detail={`to ${formatNumber(stats.people)} ${stats.people === 1 ? "person" : "people"}`} />
          <Tile label="People enrolled" value={formatNumber(enrolled.total)} detail="started a sequence" />
          <Tile label="Open rate" value={pct(stats.opened, stats.people)} detail={`${formatNumber(stats.opened)} of ${formatNumber(stats.people)} people opened`} />
          <Tile label="Reply rate" value={pct(stats.replied, stats.people, 1)} detail={`${formatNumber(stats.replied)} of ${formatNumber(stats.people)} people replied`} />
          <Tile
            label="Bounce rate"
            value={pct(stats.bounced, stats.people, 1)}
            detail={`${formatNumber(stats.bounced)} bounced · warning above ${warnAt}`}
            warning={bounceHigh ? `Above the ${warnAt} warning level` : undefined}
          />
          <Tile label="Meetings booked" value={formatNumber(total.MEETING_BOOKED)} detail={`${formatNumber(total.INTERESTED)} marked interested`} />
          <Tile label="Won" value={formatNumber(total.WON)} detail={`${formatNumber(total.PROPOSAL_SENT)} proposals sent · ${formatNumber(total.LOST)} lost`} />
          <Tile label="Apollo credits used" value={formatNumber(credits)} detail={creditsLeft === null ? "Credits left appear after the next sync" : `${formatNumber(creditsLeft)} left this cycle`} />
        </section>

        <div className="grid gap-6 xl:grid-cols-5">
          <Card className="xl:col-span-3">
            <CardHeader>
              <CardTitle>{weekly ? "Emails sent per week" : "Emails sent per day"}</CardTitle>
              <CardDescription>
                {RANGES[key]}, every member and sequence. Days are in {tz.replace(/_/g, " ")} time.
              </CardDescription>
              <CardAction>
                <ExportCsvButton filename={`emails-per-${weekly ? "week" : "day"}.csv`} headers={[weekly ? "Week starting" : "Day", "Emails sent"]} rows={series.map((d) => [d.key, d.value])} />
              </CardAction>
            </CardHeader>
            <CardContent>
              <ColumnChart data={series} unit="email" units="emails" empty="No emails were sent in this period." />
            </CardContent>
          </Card>

          <Card className="xl:col-span-2">
            <CardHeader>
              <CardTitle>Pipeline right now</CardTitle>
              <CardDescription>
                Where all {formatNumber(everyone)} {everyone === 1 ? "prospect stands" : "prospects stand"} today, whatever the period. Choose a stage to see the people.
              </CardDescription>
              <CardAction>
                <ExportCsvButton filename="pipeline-by-stage.csv" headers={["Stage", "Prospects"]} rows={[...mainStages, ...exitStages].map((r) => [r.label, r.value])} />
              </CardAction>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <BarList rows={mainStages} scaleMax={stageMax} />
              <div>
                <h3 className="mb-1 text-xs font-medium text-muted-foreground">Closed out</h3>
                <BarList rows={exitStages} scaleMax={stageMax} />
              </div>
            </CardContent>
          </Card>
        </div>

        <Card>
          <CardHeader>
            <CardTitle>By member</CardTitle>
            <CardDescription>{RANGES[key]}. Meetings and wins belong to whoever owns the prospect. The last column is today&apos;s new contacts against the member&apos;s daily cap.</CardDescription>
            <CardAction>
              <ExportCsvButton
                filename="dashboard-by-member.csv"
                headers={["Member", "People enrolled", "Emails sent", "People emailed", "Opened", "Replied", "Bounced", "Unsubscribed", "Interested", "Meetings booked", "Won", "New contacts today", "Daily cap"]}
                rows={memberRows.map((m) => [m.name, m.enrolled, m.s.emails, m.s.people, m.s.opened, m.s.replied, m.s.bounced, m.s.unsubscribed, m.o?.INTERESTED ?? 0, m.o?.MEETING_BOOKED ?? 0, m.o?.WON ?? 0, m.cap?.used ?? "", m.cap?.cap ?? ""])}
              />
            </CardAction>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Member</TableHead>
                  <TableHead className="text-right">Enrolled</TableHead>
                  <TableHead className="text-right">Emails</TableHead>
                  <TableHead className="text-right">Open rate</TableHead>
                  <TableHead className="text-right">Reply rate</TableHead>
                  <TableHead className="text-right">Bounce rate</TableHead>
                  <TableHead className="text-right">Meetings</TableHead>
                  <TableHead className="text-right">Won</TableHead>
                  <TableHead className="text-right">Today&apos;s cap</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {memberRows.map((m) => {
                  return (
                    <TableRow key={m.id || "unmapped"}>
                      <TableCell className="font-medium">{m.id ? <Link href={`/pipeline?view=table&owner=${m.id}`} className="underline-offset-2 hover:underline">{m.name}</Link> : m.name}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatNumber(m.enrolled)}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatNumber(m.s.emails)}</TableCell>
                      <TableCell className="text-right tabular-nums">{pct(m.s.opened, m.s.people)}</TableCell>
                      <TableCell className="text-right tabular-nums">{pct(m.s.replied, m.s.people, 1)}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {bounceTooHigh(m.s) ? <Warn>{pct(m.s.bounced, m.s.people, 1)}</Warn> : pct(m.s.bounced, m.s.people, 1)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{formatNumber(m.o?.MEETING_BOOKED ?? 0)}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatNumber(m.o?.WON ?? 0)}</TableCell>
                      <TableCell>{m.cap ? <CapMeter used={m.cap.used} cap={m.cap.cap} /> : <div className="text-right text-xs text-muted-foreground">{m.id ? "No mailbox" : ""}</div>}</TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>By sequence</CardTitle>
            <CardDescription>{RANGES[key]}. Sequences are written in Apollo; the sync checks their sent emails for opt-out wording.</CardDescription>
            <CardAction>
              <ExportCsvButton
                filename="dashboard-by-sequence.csv"
                headers={["Sequence", "In Apollo", "People enrolled", "Emails sent", "People emailed", "Opened", "Replied", "Bounced", "Unsubscribed", "Opt-out wording"]}
                rows={sequenceRows.map((q) => [q.name, q.archived ? "archived" : q.active ? "active" : "paused", q.enrolled, q.s.emails, q.s.people, q.s.opened, q.s.replied, q.s.bounced, q.s.unsubscribed, q.hasOptOutText === null ? "not checked" : q.hasOptOutText ? "found" : "missing"])}
              />
            </CardAction>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Sequence</TableHead>
                  <TableHead className="text-right">Enrolled</TableHead>
                  <TableHead className="text-right">Emails</TableHead>
                  <TableHead className="text-right">Open rate</TableHead>
                  <TableHead className="text-right">Reply rate</TableHead>
                  <TableHead className="text-right">Bounce rate</TableHead>
                  <TableHead className="text-right">Unsubscribed</TableHead>
                  <TableHead>Opt-out wording</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sequenceRows.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={8} className="h-20 text-center text-muted-foreground">
                      No sequences yet. They appear after the first sync with Apollo.
                    </TableCell>
                  </TableRow>
                ) : (
                  sequenceRows.map((q) => (
                    <TableRow key={q.id}>
                      <TableCell>
                        <Link href={`/emails?sequence=${q.id}`} className="font-medium underline-offset-2 hover:underline">
                          {q.name}
                        </Link>
                        {q.archived ? <span className="text-muted-foreground"> · archived</span> : q.active ? null : <span className="text-muted-foreground"> · paused</span>}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{formatNumber(q.enrolled)}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatNumber(q.s.emails)}</TableCell>
                      <TableCell className="text-right tabular-nums">{pct(q.s.opened, q.s.people)}</TableCell>
                      <TableCell className="text-right tabular-nums">{pct(q.s.replied, q.s.people, 1)}</TableCell>
                      <TableCell className="text-right tabular-nums">{bounceTooHigh(q.s) ? <Warn>{pct(q.s.bounced, q.s.people, 1)}</Warn> : pct(q.s.bounced, q.s.people, 1)}</TableCell>
                      <TableCell className="text-right tabular-nums">{formatNumber(q.s.unsubscribed)}</TableCell>
                      <TableCell>{q.hasOptOutText === false ? <Warn>Missing</Warn> : <span className="text-sm text-muted-foreground">{q.hasOptOutText ? "Found" : "Not checked yet"}</span>}</TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </>
  );
}
