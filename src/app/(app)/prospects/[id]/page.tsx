import type { ReactNode } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ActionButton } from "@/components/action-button";
import { AutoRefresh } from "@/components/auto-refresh";
import { ExportCsvButton } from "@/components/export-csv-button";
import { Engagement, MessageStatusBadge } from "@/components/message-status";
import { StageBadge } from "@/components/stage-badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDate, formatDateTime, formatNumber, timeAgo } from "@/lib/format";
import { manualTargets, suppressesOnEntry } from "@/lib/stage-rules";
import { AUTOMATIC_STAGES, STAGE_LABEL, type Stage } from "@/lib/stages";
import { requireUser } from "@/server/auth/session";
import { prisma } from "@/server/db";
import { findSuppression } from "@/server/dedup/suppression";
import { MESSAGE_STATUS_LABEL } from "@/server/pipeline/emails-query";
import { fullName } from "@/server/pipeline/query";
import { stopSequenceAction } from "../../my-queue/actions";
import { moveStageAction } from "../../pipeline/actions";
import { NotesForm } from "./notes-form";

export const metadata = { title: "Prospect" };

const ENROLLMENT_LABEL = {
  PENDING: "Waiting for Apollo to confirm",
  ACTIVE: "Running",
  PAUSED: "Paused in Apollo",
  FINISHED: "Finished",
  STOPPED: "Stopped",
  FAILED: "Failed",
} as const;

const SUPPRESSION_REASON = {
  UNSUBSCRIBED: "they unsubscribed",
  BOUNCED: "their email bounced",
  NOT_INTERESTED: "they said they are not interested",
  EXISTING_CLIENT: "they are an existing client",
  MANUAL: "a member added them",
} as const;

const AUDIT_LABEL: Record<string, string> = {
  PROSPECT_CLAIMED: "Claimed",
  CLAIM_RELEASED: "Claim released",
  ENROLLMENT_CREATED: "Enrollment started",
  ENROLLMENT_ACTIVATED: "Apollo confirmed the enrollment",
  ENROLLMENT_FAILED: "Enrollment failed",
  ENROLLMENT_STOPPED: "Sequence stopped",
  ENROLLMENT_IMPORTED: "Enrollment imported from Apollo",
  ENROLLMENT_RELEASED: "Failed enrollment released",
  PROSPECT_DUPLICATE: "Marked as a duplicate",
  NOTE_UPDATED: "Notes updated",
  ENRICHMENT_REQUESTED: "Email looked up",
  CONFLICT_CREATED: "Conflict filed",
  CONFLICT_RESOLVED: "Conflict resolved",
};

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[7.5rem_1fr] gap-2 py-1.5 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

export default async function ProspectPage(props: PageProps<"/prospects/[id]">) {
  const user = await requireUser();
  const { id } = await props.params;
  const p = await prisma.prospect.findUnique({
    where: { id },
    include: {
      company: { include: { owner: { select: { name: true } } } },
      owner: { select: { name: true } },
      claimSequence: { select: { name: true } },
      claimMailbox: { select: { emailAddress: true } },
      sourcedBy: { select: { preset: { select: { name: true } }, startedBy: { select: { name: true } } } },
      duplicateOf: { select: { id: true, firstName: true, lastName: true, lastNameObfuscated: true } },
      enrollment: { include: { sequence: true, mailbox: { select: { emailAddress: true } }, sender: { select: { name: true } } } },
    },
  });
  if (!p) notFound();

  const [messages, stageEvents, auditEvents, suppression, conflicts] = await Promise.all([
    prisma.emailMessage.findMany({ where: { prospectId: id }, orderBy: [{ stepNumber: "asc" }, { scheduledAt: "asc" }, { id: "asc" }], include: { sequence: { select: { name: true } } } }),
    prisma.prospectStageEvent.findMany({ where: { prospectId: id }, orderBy: { createdAt: "desc" }, take: 100, include: { actor: { select: { name: true } } } }),
    prisma.auditEvent.findMany({
      where: { action: { not: "STAGE_CHANGED" }, OR: [{ entityType: "Prospect", entityId: id }, ...(p.enrollment ? [{ entityType: "Enrollment", entityId: p.enrollment.id }] : [])] },
      orderBy: { createdAt: "desc" },
      take: 100,
      include: { actor: { select: { name: true } } },
    }),
    findSuppression(prisma, p.email, [p.company?.domain]),
    prisma.conflict.findMany({ where: { prospectId: id, resolved: false }, orderBy: { createdAt: "desc" } }),
  ]);

  const now = new Date();
  const name = fullName(p);
  const isAdmin = user.role === "ADMIN";
  const e = p.enrollment;
  const mine = p.ownerUserId === user.id || e?.senderUserId === user.id;
  const canMove = isAdmin || mine;
  const targets = canMove ? manualTargets(p.stage) : [];
  const running = e?.status === "ACTIVE" || e?.status === "PAUSED";
  const stopping = !!e && running && !!e.stopRequestedAt && !e.stopError;

  type Entry = { at: Date; key: string; title: ReactNode; by: string; detail?: string | null };
  const history: Entry[] = [
    ...stageEvents.map((s) => ({
      at: s.createdAt,
      key: `s-${s.id}`,
      title: (
        <>
          {s.fromStage ? `${STAGE_LABEL[s.fromStage]} → ` : ""}
          <span className="font-medium">{STAGE_LABEL[s.toStage]}</span>
        </>
      ),
      by: s.actor?.name ?? (s.actorType === "SYSTEM" ? "Sync" : "A member"),
      detail: s.reason,
    })),
    ...auditEvents.map((a) => ({
      at: a.createdAt,
      key: `a-${a.id}`,
      title: AUDIT_LABEL[a.action] ?? a.action.toLowerCase().replaceAll("_", " "),
      by: a.actor?.name ?? (a.actorType === "SYSTEM" ? "System" : "A member"),
      detail: null,
    })),
  ].sort((a, b) => b.at.getTime() - a.at.getTime());

  return (
    <>
      <AutoRefresh active={stopping || e?.status === "PENDING"} />
      <nav className="mb-3 text-sm">
        <Link href="/pipeline" className="text-muted-foreground hover:text-foreground hover:underline">
          Pipeline
        </Link>
        <span className="text-muted-foreground"> / </span>
        <span>{name}</span>
      </nav>
      <header className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="flex flex-wrap items-center gap-2 text-xl font-semibold tracking-tight">
            {name}
            <StageBadge stage={p.stage} />
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">{[p.title, p.company?.name].filter(Boolean).join(" · ")}</p>
        </div>
      </header>

      <div className="flex flex-col gap-4">
        {suppression ? (
          <Alert variant="destructive">
            <AlertTitle>On the suppression list</AlertTitle>
            <AlertDescription>
              {suppression.type === "DOMAIN" ? `The domain ${suppression.value} is suppressed` : `${suppression.value} is suppressed`} because {SUPPRESSION_REASON[suppression.reason]}. Nobody can enroll this person.
            </AlertDescription>
          </Alert>
        ) : null}
        {conflicts.length > 0 ? (
          <Alert variant="destructive">
            <AlertTitle>{conflicts.length === 1 ? "An open conflict involves this person" : `${conflicts.length} open conflicts involve this person`}</AlertTitle>
            <AlertDescription>
              {conflicts.some((c) => c.type === "DUPLICATE_RECIPIENT") ? "Apollo shows them in more than one sequence. " : "They were enrolled outside this app. "}
              {isAdmin ? (
                <Link href="/admin?tab=conflicts" className="font-medium underline underline-offset-2">
                  Review conflicts
                </Link>
              ) : (
                "An admin has been notified."
              )}
            </AlertDescription>
          </Alert>
        ) : null}
        {p.duplicateOf ? (
          <Alert>
            <AlertTitle>Duplicate of another prospect</AlertTitle>
            <AlertDescription>
              Apollo returned the same email as{" "}
              <Link href={`/prospects/${p.duplicateOf.id}`} className="font-medium underline underline-offset-2">
                {fullName(p.duplicateOf)}
              </Link>
              , so this record can&apos;t be enrolled.
            </AlertDescription>
          </Alert>
        ) : null}

        <div className="grid gap-4 lg:grid-cols-3">
          <div className="flex min-w-0 flex-col gap-4 lg:col-span-2">
            <Card>
              <CardHeader>
                <CardTitle>Stage</CardTitle>
                <CardDescription>
                  {STAGE_LABEL[p.stage]} since {formatDateTime(p.stageChangedAt)} ({timeAgo(p.stageChangedAt, now)}).
                </CardDescription>
              </CardHeader>
              <CardContent>
                {targets.length > 0 ? (
                  <div className="flex flex-col gap-2">
                    <p className="text-sm text-muted-foreground">Record how the conversation is going:</p>
                    <div className="flex flex-wrap gap-2">
                      {targets.map((to: Stage) => (
                        <ActionButton
                          key={to}
                          size="sm"
                          variant={suppressesOnEntry(to) || to === "LOST" ? "outline" : "secondary"}
                          action={moveStageAction.bind(null, p.id, to, undefined)}
                          confirm={suppressesOnEntry(to) ? `Mark ${name} as ${STAGE_LABEL[to].toLowerCase()}? Their email goes on the suppression list, so nobody in the club will email them again.` : undefined}
                        >
                          {STAGE_LABEL[to]}
                        </ActionButton>
                      ))}
                    </div>
                    {running ? <p className="text-xs text-muted-foreground">Moving them also stops their sequence, so no automatic follow-ups go out while you talk.</p> : null}
                  </div>
                ) : !canMove ? (
                  <p className="text-sm text-muted-foreground">Only {p.owner?.name ?? "the prospect's owner"} or an admin can change this prospect&apos;s stage.</p>
                ) : AUTOMATIC_STAGES.includes(p.stage) ? (
                  <p className="text-sm text-muted-foreground">Stages up to Replied are set by the Apollo sync. Once this person has been emailed you can record the outcome here.</p>
                ) : (
                  <p className="text-sm text-muted-foreground">This is a final stage.</p>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Emails</CardTitle>
                <CardDescription>{messages.length === 0 ? "No emails to this person yet." : "Every email Apollo has sent or scheduled for this person. Opens and replies appear after the next sync."}</CardDescription>
                {messages.length > 0 ? (
                  <CardAction>
                    <ExportCsvButton
                      filename={`emails-${p.id}.csv`}
                      headers={["Step", "Sequence", "Subject", "Status", "Scheduled at", "Sent at", "Opens", "Clicks", "Replied at", "Reply type"]}
                      rows={messages.map((m) => [m.stepNumber, m.sequence?.name, m.subject, MESSAGE_STATUS_LABEL[m.status], m.scheduledAt?.toISOString(), m.sentAt?.toISOString(), m.numOpens, m.numClicks, m.repliedAt?.toISOString(), m.replyClass])}
                    />
                  </CardAction>
                ) : null}
              </CardHeader>
              {messages.length > 0 ? (
                <CardContent>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="text-right">Step</TableHead>
                        <TableHead>Subject</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Response</TableHead>
                        <TableHead>Sent</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {messages.map((m) => (
                        <TableRow key={m.id}>
                          <TableCell className="text-right tabular-nums">{m.stepNumber ?? ""}</TableCell>
                          <TableCell className="max-w-72 whitespace-normal">
                            {m.subject ?? <span className="text-muted-foreground">No subject</span>}
                            {e && m.sequenceId && m.sequenceId !== e.sequenceId ? <div className="text-xs text-destructive">From another sequence: {m.sequence?.name}</div> : null}
                          </TableCell>
                          <TableCell>
                            <MessageStatusBadge status={m.status} />
                            {m.notSentReason ? <div className="mt-0.5 max-w-48 text-xs whitespace-normal text-muted-foreground">{m.notSentReason}</div> : null}
                          </TableCell>
                          <TableCell>
                            <Engagement m={m} />
                          </TableCell>
                          <TableCell className="text-sm">{m.sentAt ? formatDateTime(m.sentAt) : m.scheduledAt && (m.status === "SCHEDULED" || m.status === "DRAFTED") ? <span className="text-muted-foreground">Due {formatDateTime(m.scheduledAt)}</span> : ""}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </CardContent>
              ) : null}
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>History</CardTitle>
                <CardDescription>Every stage change and action on this prospect, newest first.</CardDescription>
              </CardHeader>
              <CardContent>
                {history.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Nothing recorded yet.</p>
                ) : (
                  <ol className="flex flex-col">
                    {history.map((h) => (
                      <li key={h.key} className="grid grid-cols-[9rem_1fr] gap-3 border-b py-2 text-sm last:border-0">
                        <time className="text-muted-foreground" dateTime={h.at.toISOString()}>
                          {formatDateTime(h.at)}
                        </time>
                        <div className="min-w-0">
                          <span>{h.title}</span>
                          <span className="text-muted-foreground"> · {h.by}</span>
                          {h.detail ? <div className="text-xs break-words text-muted-foreground">{h.detail}</div> : null}
                        </div>
                      </li>
                    ))}
                  </ol>
                )}
              </CardContent>
            </Card>
          </div>

          <div className="flex min-w-0 flex-col gap-4">
            <Card>
              <CardHeader>
                <CardTitle>Sequence</CardTitle>
              </CardHeader>
              <CardContent>
                {e ? (
                  <>
                    <dl>
                      <Field label="Sequence">{e.sequence.name}</Field>
                      <Field label="Status">
                        {ENROLLMENT_LABEL[e.status]}
                        {e.apolloStatus === "dry-run" ? <Badge variant="outline" className="ml-1.5">Dry run</Badge> : null}
                      </Field>
                      {e.currentStep ? (
                        <Field label="Step">
                          {e.currentStep}
                          {e.sequence.numSteps ? ` of ${e.sequence.numSteps}` : ""}
                        </Field>
                      ) : null}
                      <Field label="Sent by">{e.sender?.name ?? "Not mapped to a member"}</Field>
                      {e.mailbox ? <Field label="From">{e.mailbox.emailAddress}</Field> : null}
                      <Field label="Enrolled">{formatDateTime(e.enrolledAt ?? e.createdAt)}</Field>
                      <Field label="Set up in">{e.source === "APP" ? "This app" : "Apollo directly (imported)"}</Field>
                      {e.error ? <Field label="Problem">{e.error}</Field> : null}
                    </dl>
                    {running && (isAdmin || mine) ? (
                      <div className="mt-3 flex flex-col gap-2">
                        {stopping ? (
                          <p className="text-sm text-muted-foreground">Stopping the sequence…</p>
                        ) : (
                          <ActionButton
                            size="sm"
                            variant="outline"
                            className="w-fit"
                            action={stopSequenceAction.bind(null, p.id)}
                            pendingLabel="Stopping…"
                            confirm={`Stop the sequence for ${name}? No further emails will be sent to them. This cannot be restarted from here.`}
                          >
                            Stop sequence
                          </ActionButton>
                        )}
                        {e.stopError ? <p className="text-sm text-destructive">The last stop did not go through: {e.stopError} The sequence is still running.</p> : null}
                      </div>
                    ) : null}
                  </>
                ) : p.stage === "CLAIMED" ? (
                  <dl>
                    <Field label="Claimed for">{p.claimSequence?.name ?? ""}</Field>
                    <Field label="From">{p.claimMailbox?.emailAddress ?? ""}</Field>
                    <Field label="Claimed">{formatDateTime(p.claimedAt)}</Field>
                  </dl>
                ) : (
                  <p className="text-sm text-muted-foreground">Not enrolled in a sequence.</p>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Details</CardTitle>
              </CardHeader>
              <CardContent>
                <dl>
                  <Field label="Work email">
                    {p.email ? (
                      <>
                        {p.email}
                        {p.emailStatus ? <span className="text-muted-foreground"> · {p.emailStatus}</span> : null}
                      </>
                    ) : (
                      <span className="text-muted-foreground">{p.enrichRequestedAt ? "None found" : "Not looked up yet"}</span>
                    )}
                  </Field>
                  <Field label="Owner">{p.owner?.name ?? <span className="text-muted-foreground">Unowned</span>}</Field>
                  {p.seniority ? <Field label="Seniority">{p.seniority.replaceAll("_", " ")}</Field> : null}
                  {p.linkedinUrl ? (
                    <Field label="LinkedIn">
                      <a href={p.linkedinUrl} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
                        Profile
                      </a>
                    </Field>
                  ) : null}
                  {p.company ? (
                    <>
                      <Field label="Company">
                        {p.company.name}
                        {p.company.domain ? <span className="text-muted-foreground"> · {p.company.domain}</span> : null}
                      </Field>
                      <Field label="Size">
                        {p.company.sizeBucket === "SMALL" ? "Smaller startup" : "Larger startup"}
                        {p.company.employeeCount ? ` · ${formatNumber(p.company.employeeCount)} employees` : ""}
                      </Field>
                      {p.company.industry ? <Field label="Industry">{p.company.industry}</Field> : null}
                      {p.company.fundingStage ? <Field label="Funding">{p.company.fundingStage}</Field> : null}
                      <Field label="Company owner">{p.company.owner?.name ?? <span className="text-muted-foreground">Nobody yet</span>}</Field>
                      {p.company.doNotContact ? <Field label="Company">Marked do not contact</Field> : null}
                    </>
                  ) : null}
                  {p.sourcedBy ? (
                    <Field label="Found by">
                      {p.sourcedBy.startedBy.name} · {p.sourcedBy.preset.name}
                    </Field>
                  ) : null}
                  <Field label="Added">{formatDate(p.createdAt)}</Field>
                </dl>
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>Notes</CardTitle>
                <CardDescription>Visible to every member.</CardDescription>
              </CardHeader>
              <CardContent>
                <NotesForm prospectId={p.id} initial={p.notes ?? ""} />
              </CardContent>
            </Card>
          </div>
        </div>
      </div>
    </>
  );
}
