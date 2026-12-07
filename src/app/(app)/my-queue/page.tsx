import Link from "next/link";
import { ActionButton } from "@/components/action-button";
import { AutoRefresh } from "@/components/auto-refresh";
import { ExportCsvButton } from "@/components/export-csv-button";
import { PageHeader } from "@/components/page-header";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateTime, formatNumber, plural } from "@/lib/format";
import { STAGE_LABEL } from "@/lib/stages";
import { requireUser } from "@/server/auth/session";
import { getRules } from "@/server/settings";
import { prisma } from "@/server/db";
import { mailboxUsageToday } from "@/server/dedup/gate";
import { apolloRunMode, getEnv } from "@/server/env";
import type { StoredOutcome } from "@/server/jobs/enroll";
import { releaseFailedAction, stopSequenceAction } from "./actions";
import { ClaimedTable, ClaimForm, type ClaimedRow } from "./queue-client";

export const metadata = { title: "My queue" };

const fullName = (p: { firstName: string | null; lastName: string | null; lastNameObfuscated: string | null }) =>
  [p.firstName, p.lastName ?? p.lastNameObfuscated].filter(Boolean).join(" ") || "Unknown";
const sizeLabel = (c: { sizeBucket: "SMALL" | "LARGE" | null; employeeCount: number | null } | null) =>
  c ? [c.sizeBucket === "SMALL" ? "Smaller startup" : c.sizeBucket === "LARGE" ? "Larger startup" : null, c.employeeCount ? `${formatNumber(c.employeeCount)} employees` : null].filter(Boolean).join(" · ") : null;

const OUTCOME: Record<StoredOutcome["status"], { label: string; variant: "default" | "secondary" | "outline" | "destructive" }> = {
  ACTIVE: { label: "Enrolled", variant: "default" },
  FAILED: { label: "Failed", variant: "destructive" },
  PENDING: { label: "Unconfirmed", variant: "secondary" },
  REJECTED: { label: "Blocked", variant: "outline" },
};

function parseOutcomes(v: unknown): StoredOutcome[] {
  if (!Array.isArray(v)) return [];
  return v.filter((o): o is StoredOutcome => typeof o === "object" && o !== null && typeof (o as StoredOutcome).prospectId === "string" && (o as StoredOutcome).status in OUTCOME);
}

export default async function MyQueuePage() {
  const user = await requireUser();
  const env = getEnv();
  const now = new Date();
  const mode = apolloRunMode(env);
  const dayAgo = new Date(now.getTime() - 24 * 3600 * 1000);

  const [mailboxes, sequences, pool, claimed, batches, attention, running] = await Promise.all([
    prisma.mailbox.findMany({ where: { userId: user.id, active: true }, orderBy: { emailAddress: "asc" } }),
    prisma.sequence.findMany({ where: { active: true, archived: false }, orderBy: { name: "asc" } }),
    prisma.prospect.findMany({ where: { stage: "READY", ownerUserId: null }, select: { company: { select: { sizeBucket: true } } } }),
    prisma.prospect.findMany({
      where: { ownerUserId: user.id, stage: "CLAIMED", enrollment: { is: null } },
      orderBy: [{ claimedAt: "asc" }, { id: "asc" }],
      include: { company: true, claimSequence: true, claimMailbox: true },
    }),
    prisma.enrollBatch.findMany({ where: { senderUserId: user.id, createdAt: { gte: dayAgo } }, orderBy: { createdAt: "desc" }, take: 5 }),
    prisma.enrollment.findMany({
      where: { senderUserId: user.id, OR: [{ status: { in: ["FAILED", "PENDING"] } }, { status: { in: ["ACTIVE", "PAUSED"] }, stopError: { not: null } }] },
      orderBy: { createdAt: "desc" },
      take: 100,
      include: { prospect: { include: { company: true } }, sequence: true },
    }),
    prisma.enrollment.findMany({
      where: { senderUserId: user.id, status: { in: ["ACTIVE", "PAUSED"] } },
      orderBy: { createdAt: "desc" },
      take: 300,
      include: { prospect: { include: { company: true } }, sequence: true, mailbox: true },
    }),
  ]);
  const usage = await Promise.all(mailboxes.map((m) => mailboxUsageToday(prisma, m.id, now, env.capTimezone)));

  // What the admin has not yet confirmed about the sequence templates (CAN-SPAM).
  const { compliance } = await getRules(prisma);
  const unchecked = [
    compliance.realSenderIdentity ? null : "a real sender identity",
    compliance.physicalMailingAddress ? null : "a physical mailing address",
    compliance.workingOptOutLine ? null : "a working opt-out line",
  ].filter((x): x is string => x !== null);
  const noOptOut = sequences.filter((q) => q.hasOptOutText === false);

  const inFlightIds = new Set(batches.filter((b) => b.status === "QUEUED" || b.status === "RUNNING").flatMap((b) => b.prospectIds));
  const claimedRows: ClaimedRow[] = claimed.map((p) => ({
    id: p.id,
    name: fullName(p),
    title: p.title,
    company: p.company?.name ?? null,
    size: sizeLabel(p.company),
    email: p.email,
    sequence: p.claimSequence?.name ?? null,
    mailbox: p.claimMailbox?.emailAddress ?? null,
    claimedAt: p.claimedAt?.toISOString() ?? null,
    enrolling: inFlightIds.has(p.id),
  }));

  // Names for the prospects mentioned in recent enroll results.
  const batchIds = [...new Set(batches.flatMap((b) => b.prospectIds))];
  const named = batchIds.length
    ? await prisma.prospect.findMany({ where: { id: { in: batchIds } }, select: { id: true, firstName: true, lastName: true, lastNameObfuscated: true, email: true, company: { select: { name: true } } } })
    : [];
  const byId = new Map(named.map((p) => [p.id, p]));
  const stopping = running.some((e) => e.stopRequestedAt && !e.stopError);
  const busy = inFlightIds.size > 0 || stopping || attention.some((e) => e.status === "PENDING");
  const poolCounts = {
    total: pool.length,
    SMALL: pool.filter((p) => p.company?.sizeBucket === "SMALL").length,
    LARGE: pool.filter((p) => p.company?.sizeBucket === "LARGE").length,
  };

  return (
    <>
      <AutoRefresh active={busy} />
      <PageHeader title="My queue" description="Claim ready prospects, review them, then enroll them into one of your Apollo sequences." />

      <div className="flex flex-col gap-6">
        {unchecked.length > 0 || noOptOut.length > 0 ? (
          <Alert>
            <AlertTitle>Before you enroll: check your sequence&apos;s emails</AlertTitle>
            <AlertDescription>
              {unchecked.length > 0 ? (
                <p>
                  An admin has not yet confirmed that the sequence templates have {unchecked.join(", ").replace(/, ([^,]*)$/, " and $1")}. US law (CAN-SPAM) requires all three in every email{user.role === "ADMIN" ? "; tick them off under Admin, Compliance once you have checked." : "."}
                </p>
              ) : null}
              {noOptOut.length > 0 ? (
                <p>
                  No opt-out wording was found in recent emails from: {noOptOut.map((q) => q.name).join(", ")}. Add an unsubscribe line in Apollo before enrolling anyone in {noOptOut.length === 1 ? "it" : "them"}.
                </p>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}
        {mailboxes.length === 0 ? (
          <Alert variant="destructive">
            <AlertTitle>No Apollo mailbox is mapped to you</AlertTitle>
            <AlertDescription>You can&apos;t claim or enroll until an admin maps your Apollo mailbox to your account under Admin, Members.</AlertDescription>
          </Alert>
        ) : sequences.length === 0 ? (
          <Alert>
            <AlertTitle>No active sequences</AlertTitle>
            <AlertDescription>Create and activate a sequence in Apollo, then run a sync. Sequences appear here after the next sync.</AlertDescription>
          </Alert>
        ) : (
          <Card>
            <CardHeader>
              <CardTitle>Claim prospects</CardTitle>
              <CardDescription>A claim reserves people for you so nobody else can enroll them. Claims count toward your mailbox&apos;s daily cap.</CardDescription>
            </CardHeader>
            <CardContent>
              <ClaimForm
                sequences={sequences.map((s) => ({ id: s.id, name: s.name, steps: s.numSteps, optOutMissing: s.hasOptOutText === false }))}
                mailboxes={mailboxes.map((m, i) => ({ id: m.id, email: m.emailAddress, cap: m.dailyNewContactCap, used: usage[i]?.used ?? 0 }))}
                pool={poolCounts}
              />
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader>
            <CardTitle>Claimed, ready to enroll</CardTitle>
            <CardDescription>Review the list, untick anyone you don&apos;t want to email, then enroll. Released prospects go back to the pool.</CardDescription>
          </CardHeader>
          <CardContent>{claimedRows.length === 0 ? <p className="text-sm text-muted-foreground">Nothing claimed. Claim prospects above to start.</p> : <ClaimedTable rows={claimedRows} mode={mode} />}</CardContent>
        </Card>

        {batches.length > 0 ? (
          <Card>
            <CardHeader>
              <CardTitle>Enroll results</CardTitle>
              <CardDescription>What happened to each person in your enroll runs from the last 24 hours.</CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col gap-5">
              {batches.map((b, i) => {
                const outcomes = parseOutcomes(b.outcomes);
                const count = (s: StoredOutcome["status"]) => outcomes.filter((o) => o.status === s).length;
                const summary =
                  b.status === "QUEUED"
                    ? "Waiting for the worker…"
                    : b.status === "RUNNING"
                      ? "Enrolling…"
                      : b.status === "FAILED"
                        ? `The run stopped: ${b.error ?? "unknown error"}`
                        : [`${count("ACTIVE")} enrolled`, count("REJECTED") ? `${count("REJECTED")} blocked` : null, count("FAILED") ? `${count("FAILED")} failed` : null, count("PENDING") ? `${count("PENDING")} unconfirmed` : null]
                            .filter(Boolean)
                            .join(", ");
                const body = (
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Prospect</TableHead>
                        <TableHead>Result</TableHead>
                        <TableHead>Reason</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {outcomes.map((o) => {
                        const p = byId.get(o.prospectId);
                        const style = OUTCOME[o.status];
                        return (
                          <TableRow key={o.prospectId}>
                            <TableCell>
                              <Link href={`/prospects/${o.prospectId}`} className="font-medium hover:underline">
                                {p ? fullName(p) : "Unknown"}
                              </Link>
                              <span className="text-muted-foreground"> · {p?.company?.name ?? ""}</span>
                            </TableCell>
                            <TableCell>
                              <Badge variant={style.variant}>{o.status === "ACTIVE" && b.dryRun ? "Recorded (dry run)" : style.label}</Badge>
                            </TableCell>
                            <TableCell className="max-w-md text-sm whitespace-normal text-muted-foreground">{o.reason ?? ""}</TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                );
                return (
                  <div key={b.id} className="flex flex-col gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-medium">{formatDateTime(b.createdAt)}</span>
                      <span className="text-muted-foreground">
                        {plural(b.prospectIds.length, "prospect")} · {summary}
                      </span>
                      {b.dryRun ? <Badge variant="outline">Dry run</Badge> : null}
                    </div>
                    {outcomes.length === 0 ? null : i === 0 ? body : (
                      <details className="text-sm">
                        <summary className="cursor-pointer text-muted-foreground">Show each prospect</summary>
                        <div className="mt-2">{body}</div>
                      </details>
                    )}
                  </div>
                );
              })}
            </CardContent>
          </Card>
        ) : null}

        {attention.length > 0 ? (
          <Card>
            <CardHeader>
              <CardTitle>Needs attention</CardTitle>
              <CardDescription>
                Failed enrollments are never retried automatically, so nobody is emailed twice by accident. {user.role === "ADMIN" ? "Release one to put the prospect back in the pool." : "An admin can release a prospect back to the pool."}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Prospect</TableHead>
                    <TableHead>Sequence</TableHead>
                    <TableHead>Problem</TableHead>
                    <TableHead>When</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {attention.map((e) => (
                    <TableRow key={e.id}>
                      <TableCell>
                        <Link href={`/prospects/${e.prospectId}`} className="font-medium hover:underline">
                          {fullName(e.prospect)}
                        </Link>
                        <span className="text-muted-foreground"> · {e.prospect.company?.name ?? ""}</span>
                      </TableCell>
                      <TableCell className="text-sm">{e.sequence.name}</TableCell>
                      <TableCell className="max-w-md text-sm whitespace-normal">
                        {e.status === "FAILED" ? (
                          <>
                            <Badge variant="destructive">Failed</Badge> <span className="text-muted-foreground">{e.error ?? "Apollo did not accept this contact."}</span>
                          </>
                        ) : e.status === "PENDING" ? (
                          <>
                            <Badge variant="secondary">Unconfirmed</Badge> <span className="text-muted-foreground">Waiting for Apollo to confirm. This is checked again on every sync.</span>
                          </>
                        ) : (
                          <>
                            <Badge variant="destructive">Stop failed</Badge> <span className="text-muted-foreground">{e.stopError} The sequence is still running.</span>
                          </>
                        )}
                      </TableCell>
                      <TableCell className="text-sm text-muted-foreground">{formatDateTime(e.createdAt)}</TableCell>
                      <TableCell className="text-right">
                        {e.status === "FAILED" && user.role === "ADMIN" ? (
                          <ActionButton size="sm" variant="outline" action={releaseFailedAction.bind(null, e.id)} confirm="Release this prospect back to the pool? Check in Apollo first that they were not added to the sequence.">
                            Release
                          </ActionButton>
                        ) : e.status !== "FAILED" && e.status !== "PENDING" ? (
                          <ActionButton size="sm" variant="outline" action={stopSequenceAction.bind(null, e.prospectId)} pendingLabel="Stopping…">
                            Try stop again
                          </ActionButton>
                        ) : null}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        ) : null}

        <Card>
          <CardHeader>
            <CardTitle>In sequence</CardTitle>
            <CardDescription>People you enrolled whose sequence is still running. Stopping ends all further steps for that person.</CardDescription>
            <CardAction>
              <ExportCsvButton
                filename="my-active-sequences.csv"
                headers={["Name", "Title", "Company", "Email", "Stage", "Sequence", "Mailbox", "Step", "Enrolled at", "Status"]}
                rows={running.map((e) => [fullName(e.prospect), e.prospect.title, e.prospect.company?.name, e.prospect.email, STAGE_LABEL[e.prospect.stage], e.sequence.name, e.mailbox?.emailAddress, e.currentStep, (e.enrolledAt ?? e.createdAt).toISOString(), e.apolloStatus === "dry-run" ? "dry run" : e.status.toLowerCase()])}
              />
            </CardAction>
          </CardHeader>
          <CardContent>
            {running.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nobody is in a sequence yet.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Prospect</TableHead>
                    <TableHead>Stage</TableHead>
                    <TableHead>Sequence</TableHead>
                    <TableHead>Send from</TableHead>
                    <TableHead>Step</TableHead>
                    <TableHead>Enrolled</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {running.map((e) => (
                    <TableRow key={e.id}>
                      <TableCell>
                        <Link href={`/prospects/${e.prospectId}`} className="font-medium hover:underline">
                          {fullName(e.prospect)}
                        </Link>
                        <div className="text-xs text-muted-foreground">{[e.prospect.title, e.prospect.company?.name].filter(Boolean).join(" · ")}</div>
                      </TableCell>
                      <TableCell>
                        <Badge variant="secondary">{STAGE_LABEL[e.prospect.stage]}</Badge>
                        {e.apolloStatus === "dry-run" ? <Badge variant="outline" className="ml-1">Dry run</Badge> : null}
                        {e.status === "PAUSED" ? <Badge variant="outline" className="ml-1">Paused in Apollo</Badge> : null}
                      </TableCell>
                      <TableCell className="text-sm">{e.sequence.name}</TableCell>
                      <TableCell className="text-sm">{e.mailbox?.emailAddress ?? ""}</TableCell>
                      <TableCell className="text-sm tabular-nums">{e.currentStep ? `${e.currentStep}${e.sequence.numSteps ? ` of ${e.sequence.numSteps}` : ""}` : ""}</TableCell>
                      <TableCell className="text-sm text-muted-foreground">{formatDateTime(e.enrolledAt ?? e.createdAt)}</TableCell>
                      <TableCell className="text-right">
                        {e.stopRequestedAt && !e.stopError ? (
                          <span className="text-sm text-muted-foreground">Stopping…</span>
                        ) : (
                          <ActionButton
                            size="sm"
                            variant="outline"
                            action={stopSequenceAction.bind(null, e.prospectId)}
                            pendingLabel="Stopping…"
                            confirm={`Stop the sequence for ${fullName(e.prospect)}? No further emails will be sent to them. This cannot be restarted from here.`}
                          >
                            Stop
                          </ActionButton>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>
    </>
  );
}
