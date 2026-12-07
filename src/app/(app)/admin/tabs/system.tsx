import Link from "next/link";
import { ActionButton } from "@/components/action-button";
import { ActionForm } from "@/components/action-form";
import { ExportCsvButton } from "@/components/export-csv-button";
import { FilterField, FilterForm } from "@/components/filter-form";
import { ExportLink, PAGE_SIZE, Pagination } from "@/components/list-controls";
import { NativeSelect } from "@/components/native-select";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateTime, formatNumber, timeAgo } from "@/lib/format";
import { auditDetails, auditWhere } from "@/server/admin/queries";
import { prisma } from "@/server/db";
import { apolloRunMode, getEnv } from "@/server/env";
import { fullName, parsePage, withParams, type SearchParams } from "@/server/pipeline/query";
import { CURSOR } from "@/server/sync/cursor";
import { getSyncStatus } from "@/server/sync/status";
import { getCreditSnapshot } from "@/server/sync/usage";
import { releaseFailedAction } from "../../my-queue/actions";
import { purgeDryRunAction, resolveConflictAction } from "../actions";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? (v[0] ?? "") : (v ?? "")).trim();
const humanize = (key: string) =>
  key
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replaceAll("_", " ")
    .toLowerCase()
    .replace(/^./, (c) => c.toUpperCase());

/** Flatten a conflict's stored details into "label: value" lines a person can read. */
function detailLines(value: unknown, prefix = ""): [string, string][] {
  if (value === null || value === undefined || value === "") return [];
  if (Array.isArray(value)) {
    return value.slice(0, 10).flatMap((v, i) =>
      typeof v === "object" && v !== null
        ? [[`${prefix || "Item"} ${i + 1}`, Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== null && x !== "").map(([k, x]) => `${humanize(k).toLowerCase()} ${String(x)}`).join(", ")] as [string, string]]
        : [[`${prefix || "Item"} ${i + 1}`, String(v)] as [string, string]],
    );
  }
  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>)
      .filter(([k]) => k !== "demo")
      .flatMap(([k, v]) => detailLines(v, prefix ? `${prefix}: ${humanize(k).toLowerCase()}` : humanize(k)));
  }
  return [[prefix, String(value)]];
}

const CONFLICT_TITLE = {
  DUPLICATE_RECIPIENT: "Same person in more than one sequence",
  ENROLLED_OUTSIDE_APP: "Enrolled outside this app",
  OTHER: "Needs a look",
} as const;
const CONFLICT_ADVICE = {
  DUPLICATE_RECIPIENT: "In Apollo, remove them from the second sequence so they stop getting two sets of emails. Then say what you did here.",
  ENROLLED_OUTSIDE_APP: "Someone added them to a sequence directly in Apollo. The enrollment and its emails have been imported, so nobody else can enroll them. Remind the sender to enroll from My queue.",
  OTHER: "Check the details and note what you did.",
} as const;

export async function ConflictsTab() {
  const [open, resolved, failed] = await Promise.all([
    prisma.conflict.findMany({ where: { resolved: false }, orderBy: { createdAt: "desc" }, take: 100 }),
    prisma.conflict.findMany({ where: { resolved: true }, orderBy: { resolvedAt: "desc" }, take: 25, include: { resolvedBy: { select: { name: true } } } }),
    prisma.enrollment.findMany({ where: { status: "FAILED" }, orderBy: { createdAt: "desc" }, take: 100, include: { prospect: { include: { company: { select: { name: true } } } }, sequence: { select: { name: true } }, sender: { select: { name: true } } } }),
  ]);
  const ids = [...new Set([...open, ...resolved].map((c) => c.prospectId).filter((x): x is string => !!x))];
  const prospects = ids.length ? await prisma.prospect.findMany({ where: { id: { in: ids } }, select: { id: true, firstName: true, lastName: true, lastNameObfuscated: true } }) : [];
  const nameOf = new Map(prospects.map((p) => [p.id, fullName(p)]));
  const email = (details: unknown) => (typeof details === "object" && details !== null && typeof (details as { email?: unknown }).email === "string" ? (details as { email: string }).email : "");

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Open conflicts</CardTitle>
          <CardDescription>Filed by the sync when Apollo shows something this app would not have allowed: a person in two sequences, or an enrollment made directly in Apollo.</CardDescription>
          <CardAction>
            <ExportCsvButton
              filename="conflicts.csv"
              headers={["Filed at", "Type", "Email", "Prospect", "Details", "Resolved", "Resolution"]}
              rows={[...open, ...resolved].map((c) => [c.createdAt.toISOString(), CONFLICT_TITLE[c.type], email(c.details), c.prospectId ? nameOf.get(c.prospectId) : "", detailLines(c.details).map(([k, v]) => `${k}: ${v}`).join("; "), c.resolved ? "yes" : "no", c.resolution])}
            />
          </CardAction>
        </CardHeader>
        <CardContent>
          {open.length === 0 ? (
            <p className="text-sm text-muted-foreground">No open conflicts.</p>
          ) : (
            <ul className="flex flex-col gap-4">
              {open.map((c) => (
                <li key={c.id} className="rounded-lg border p-4">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge variant="destructive">{CONFLICT_TITLE[c.type]}</Badge>
                    <span className="font-medium">{c.prospectId ? <Link href={`/prospects/${c.prospectId}`} className="underline underline-offset-2">{nameOf.get(c.prospectId) ?? email(c.details)}</Link> : email(c.details)}</span>
                    <span className="text-sm text-muted-foreground">filed {formatDateTime(c.createdAt)}</span>
                  </div>
                  <dl className="mt-3 grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[14rem_1fr]">
                    {detailLines(c.details).map(([k, v], i) => (
                      <div key={i} className="contents">
                        <dt className="text-muted-foreground">{k}</dt>
                        <dd className="min-w-0 break-words">{v}</dd>
                      </div>
                    ))}
                  </dl>
                  <p className="mt-3 text-sm text-muted-foreground">{CONFLICT_ADVICE[c.type]}</p>
                  <ActionForm action={resolveConflictAction} submitLabel="Mark resolved" submitVariant="secondary" className="mt-3 max-w-xl">
                    <input type="hidden" name="conflictId" value={c.id} />
                    <label htmlFor={`res-${c.id}`} className="text-sm font-medium">
                      What was done
                    </label>
                    <Input id={`res-${c.id}`} name="resolution" required maxLength={500} autoComplete="off" placeholder="e.g. Removed from the second sequence in Apollo" />
                  </ActionForm>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Failed enrollments</CardTitle>
          <CardDescription>Apollo refused or skipped these people. They are never retried automatically. Check in Apollo that the person is not in the sequence, then release them so they can be claimed again.</CardDescription>
        </CardHeader>
        <CardContent>
          {failed.length === 0 ? (
            <p className="text-sm text-muted-foreground">No failed enrollments.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Prospect</TableHead>
                  <TableHead>Sequence</TableHead>
                  <TableHead>Sender</TableHead>
                  <TableHead>Why it failed</TableHead>
                  <TableHead>When</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {failed.map((e) => (
                  <TableRow key={e.id}>
                    <TableCell>
                      <Link href={`/prospects/${e.prospectId}`} className="font-medium hover:underline">
                        {fullName(e.prospect)}
                      </Link>
                      <span className="text-muted-foreground"> · {e.prospect.company?.name ?? ""}</span>
                    </TableCell>
                    <TableCell className="text-sm">{e.sequence.name}</TableCell>
                    <TableCell className="text-sm">{e.sender?.name ?? ""}</TableCell>
                    <TableCell className="max-w-72 text-sm whitespace-normal text-muted-foreground">{e.error ?? "Apollo did not accept this contact."}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">{formatDateTime(e.createdAt)}</TableCell>
                    <TableCell className="text-right">
                      <ActionButton size="sm" variant="outline" action={releaseFailedAction.bind(null, e.id)} confirm="Release this prospect back to the pool? Check in Apollo first that they were not added to the sequence.">
                        Release
                      </ActionButton>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      {resolved.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Recently resolved</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Type</TableHead>
                  <TableHead>Person</TableHead>
                  <TableHead>What was done</TableHead>
                  <TableHead>Resolved</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {resolved.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell className="text-sm">{CONFLICT_TITLE[c.type]}</TableCell>
                    <TableCell className="text-sm">{c.prospectId ? <Link href={`/prospects/${c.prospectId}`} className="hover:underline">{nameOf.get(c.prospectId) ?? email(c.details)}</Link> : email(c.details)}</TableCell>
                    <TableCell className="max-w-96 text-sm whitespace-normal">{c.resolution}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {formatDateTime(c.resolvedAt)} · {c.resolvedBy?.name ?? ""}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}

type Window = { limit?: number | null; consumed?: number | null; left_over?: number | null } | null;
const usageCell = (w: unknown) => {
  const v = w as Window;
  if (!v || v.limit === null || v.limit === undefined) return "";
  return `${formatNumber(v.consumed ?? 0)} of ${formatNumber(v.limit)}`;
};
const nearLimit = (w: unknown) => {
  const v = w as Window;
  return !!v && typeof v.limit === "number" && v.limit > 0 && (v.consumed ?? 0) / v.limit >= 0.8;
};

const CREDIT_LABEL: Record<string, string> = { lead_credit: "Email reveals (lead credits)", direct_dial_credit: "Phone numbers", export_credit: "Exports", ai_credit: "AI" };
const JOB_LABEL: Record<string, string> = {
  [CURSOR.all]: "Sync (every 10 minutes)",
  [CURSOR.full]: "Full re-read (nightly)",
  [CURSOR.contacts]: "Contacts",
  [CURSOR.engagement]: "Opens and replies",
  [CURSOR.directory]: "Apollo users and mailboxes",
  [CURSOR.usage]: "Usage and credits",
};

export async function ApolloTab() {
  const now = new Date();
  const env = getEnv();
  const mode = apolloRunMode(env);
  const [usage, credits, sync, cursors, dryRuns] = await Promise.all([
    prisma.apiUsageSnapshot.findMany({ orderBy: { endpoint: "asc" } }),
    getCreditSnapshot(prisma),
    getSyncStatus(prisma, now),
    prisma.syncCursor.findMany({ orderBy: { job: "asc" } }),
    prisma.enrollment.count({ where: { apolloStatus: "dry-run", source: "APP" } }),
  ]);
  const report = sync.report;
  const used = usage.filter((u) => [u.minute, u.hour, u.day].some((w) => ((w as Window)?.consumed ?? 0) > 0));
  const shown = used.length > 0 ? used : usage.slice(0, 12);
  const stale = sync.lastSuccessAt ? now.getTime() - sync.lastSuccessAt.getTime() > 30 * 60_000 : true;

  return (
    <div className="flex flex-col gap-6">
      {stale ? (
        <Alert variant="destructive">
          <AlertTitle>{sync.lastSuccessAt ? `The last complete sync was ${timeAgo(sync.lastSuccessAt, now)}` : "No sync has completed yet"}</AlertTitle>
          <AlertDescription>The sync runs in the worker every 10 minutes. If this does not clear, check that the worker process is running and look at its log.</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Connection</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid gap-x-4 gap-y-1.5 text-sm sm:grid-cols-[12rem_1fr]">
            <dt className="text-muted-foreground">Mode</dt>
            <dd>
              {mode === "mock" ? "Mock: Apollo is simulated with sample data. Nothing is sent." : mode === "dry-run" ? "Dry run: reads use the real Apollo account; contacts are not created and nobody is enrolled." : "Live: enrollments are sent to Apollo."}
            </dd>
            <dt className="text-muted-foreground">API key</dt>
            <dd>{mode === "mock" ? "Not used in mock mode" : "Held by the worker process only (never shown here or sent to the browser)"}</dd>
            <dt className="text-muted-foreground">Daily cap time zone</dt>
            <dd>{env.capTimezone}</dd>
          </dl>
          {dryRuns > 0 ? (
            <div className="mt-4 flex flex-wrap items-center gap-3 rounded-lg border p-3 text-sm">
              <span>
                {formatNumber(dryRuns)} {dryRuns === 1 ? "enrollment was" : "enrollments were"} recorded in dry-run mode and never sent to Apollo. Discard them before going live so those people can be enrolled for real.
              </span>
              <ActionButton size="sm" variant="outline" action={purgeDryRunAction} confirm="Discard every dry-run enrollment? The prospects go back to Ready. Real enrollments are not touched.">
                Discard dry-run enrollments
              </ActionButton>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Sync</CardTitle>
          <CardDescription>
            {sync.lastRunAt ? `Last run ${timeAgo(sync.lastRunAt, now)}` : "Has not run yet"}
            {report?.durationMs !== undefined ? `, took ${(report.durationMs / 1000).toFixed(1)} s` : ""}
            {report?.truncated ? ". It hit its page budget and will continue on the next run" : ""}.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {report?.errors && report.errors.length > 0 ? (
            <Alert variant="destructive">
              <AlertTitle>{report.errors.length === 1 ? "One step of the last sync failed" : `${report.errors.length} steps of the last sync failed`}</AlertTitle>
              <AlertDescription>
                <ul className="list-disc pl-4">
                  {report.errors.map((e, i) => (
                    <li key={i}>
                      {humanize(e.step)}: {e.error}
                    </li>
                  ))}
                </ul>
                The other steps ran. Failed steps are tried again on the next sync.
              </AlertDescription>
            </Alert>
          ) : null}
          {report ? (
            <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
              {(
                [
                  ["Emails read", report.messages?.seen],
                  ["New emails", report.messages?.created],
                  ["Contacts read", report.contacts?.seen],
                  ["Enrollments imported", report.contacts?.imported],
                  ["Stage changes", report.stageChanges],
                  ["Newly suppressed", report.suppressed],
                  ["Conflicts filed", report.conflictsFiled],
                  ["Sequences", report.sequences?.seen],
                ] as const
              ).map(([label, value]) => (
                <div key={label}>
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="text-base font-medium tabular-nums">{value === undefined || value === null ? "–" : formatNumber(value)}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Job</TableHead>
                <TableHead>Last run</TableHead>
                <TableHead>Last success</TableHead>
                <TableHead>Last problem</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {cursors.map((c) => (
                <TableRow key={c.job}>
                  <TableCell>{JOB_LABEL[c.job] ?? c.job}</TableCell>
                  <TableCell className="text-sm text-muted-foreground">{timeAgo(c.lastRunAt, now)}</TableCell>
                  <TableCell className="text-sm text-muted-foreground">{timeAgo(c.lastSuccessAt, now)}</TableCell>
                  <TableCell className="max-w-96 text-sm whitespace-normal text-destructive">{c.lastError ?? ""}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Credits</CardTitle>
          <CardDescription>
            {credits ? `As Apollo reported ${timeAgo(credits.capturedAt, now)}.` : "Not read yet."}
            {credits?.cycle?.end ? ` The current cycle ends ${formatDateTime(credits.cycle.end)}.` : ""} Looking up an email costs one lead credit; searching people costs none.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {credits && Object.keys(credits.stats).length > 0 ? (
            <Table className="max-w-2xl">
              <TableHeader>
                <TableRow>
                  <TableHead>Credit type</TableHead>
                  <TableHead className="text-right">Used</TableHead>
                  <TableHead className="text-right">Limit</TableHead>
                  <TableHead className="text-right">Left</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {Object.entries(credits.stats).map(([type, s]) => (
                  <TableRow key={type}>
                    <TableCell>{CREDIT_LABEL[type] ?? humanize(type)}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatNumber(s.consumed) || "–"}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatNumber(s.limit) || "–"}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatNumber(s.left) || "–"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          ) : (
            <p className="text-sm text-muted-foreground">Apollo has not reported a credit balance. This needs a master API key.</p>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>API rate limits</CardTitle>
          <CardDescription>
            Calls used against Apollo&apos;s limits, per endpoint, as Apollo last reported{usage[0] ? ` ${timeAgo(usage[0].capturedAt, now)}` : ""}. The worker slows itself down before a limit is reached and backs off when Apollo answers &quot;too many requests&quot;.
            {used.length === 0 && usage.length > 0 ? " No calls have been counted yet, so a sample of endpoints is shown." : ""}
          </CardDescription>
          <CardAction>
            <ExportCsvButton
              filename="apollo-api-usage.csv"
              headers={["Endpoint", "Minute used", "Minute limit", "Hour used", "Hour limit", "Day used", "Day limit", "Last too-many-requests"]}
              rows={usage.map((u) => [u.endpoint, (u.minute as Window)?.consumed, (u.minute as Window)?.limit, (u.hour as Window)?.consumed, (u.hour as Window)?.limit, (u.day as Window)?.consumed, (u.day as Window)?.limit, u.last429At?.toISOString()])}
            />
          </CardAction>
        </CardHeader>
        <CardContent>
          {usage.length === 0 ? (
            <p className="text-sm text-muted-foreground">Not read yet. The worker fetches this every 30 minutes.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Endpoint</TableHead>
                  <TableHead className="text-right">This minute</TableHead>
                  <TableHead className="text-right">This hour</TableHead>
                  <TableHead className="text-right">Today</TableHead>
                  <TableHead>Last &quot;too many requests&quot;</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {shown.map((u) => (
                  <TableRow key={u.endpoint}>
                    <TableCell className="font-mono text-xs">{u.endpoint}</TableCell>
                    {[u.minute, u.hour, u.day].map((w, i) => (
                      <TableCell key={i} className="text-right tabular-nums">
                        {usageCell(w)}
                        {nearLimit(w) ? <Badge variant="destructive" className="ml-2">Near limit</Badge> : null}
                      </TableCell>
                    ))}
                    <TableCell className="text-sm text-muted-foreground">{u.last429At ? timeAgo(u.last429At, now) : "Never"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export async function AuditTab({ sp }: { sp: SearchParams }) {
  const where = auditWhere(sp);
  const page = parsePage(sp);
  const [total, events, actions, members] = await Promise.all([
    prisma.auditEvent.count({ where }),
    prisma.auditEvent.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE, include: { actor: { select: { name: true } } } }),
    prisma.auditEvent.groupBy({ by: ["action"], _count: { _all: true }, orderBy: { action: "asc" } }),
    prisma.user.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);
  const filtered = !!(one(sp.action) || one(sp.actor) || one(sp.entity));

  return (
    <Card>
      <CardHeader>
        <CardTitle>Audit log</CardTitle>
        <CardDescription>Every claim, enrollment, stage change, suppression and settings change, newest first. Entries can&apos;t be edited or deleted.</CardDescription>
        <CardAction>
          <ExportLink href={`/admin/export${withParams({ what: "audit", action: one(sp.action), actor: one(sp.actor), entity: one(sp.entity) }, {})}`} />
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <FilterForm hidden={{ tab: "audit", entity: one(sp.entity) || undefined }}>
          <FilterField label="Action" htmlFor="a-action" className="w-60">
            <NativeSelect id="a-action" name="action" defaultValue={one(sp.action)}>
              <option value="">Any action</option>
              {actions.map((a) => (
                <option key={a.action} value={a.action}>
                  {humanize(a.action)} ({formatNumber(a._count._all)})
                </option>
              ))}
            </NativeSelect>
          </FilterField>
          <FilterField label="Done by" htmlFor="a-actor" className="w-48">
            <NativeSelect id="a-actor" name="actor" defaultValue={one(sp.actor)}>
              <option value="">Anyone</option>
              <option value="system">System (sync and jobs)</option>
              {members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </NativeSelect>
          </FilterField>
          <Button type="submit" variant="secondary">
            Apply
          </Button>
          {filtered ? (
            <Button asChild variant="ghost">
              <Link href="/admin?tab=audit">Clear filters</Link>
            </Button>
          ) : null}
        </FilterForm>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>When</TableHead>
              <TableHead>Done by</TableHead>
              <TableHead>Action</TableHead>
              <TableHead>On</TableHead>
              <TableHead>Details</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {events.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="h-20 text-center text-muted-foreground">
                  {filtered ? "Nothing matches these filters." : "Nothing recorded yet."}
                </TableCell>
              </TableRow>
            ) : (
              events.map((e) => {
                const payload = auditDetails(e.payload);
                return (
                  <TableRow key={e.id}>
                    <TableCell className="text-sm text-muted-foreground">{formatDateTime(e.createdAt)}</TableCell>
                    <TableCell className="text-sm">{e.actor?.name ?? (e.actorType === "SYSTEM" ? "System" : "Unknown")}</TableCell>
                    <TableCell className="text-sm font-medium">{humanize(e.action)}</TableCell>
                    <TableCell className="text-sm">
                      {e.entityType === "Prospect" ? (
                        <Link href={`/prospects/${e.entityId}`} className="underline underline-offset-2">
                          Prospect
                        </Link>
                      ) : (
                        humanize(e.entityType)
                      )}
                    </TableCell>
                    <TableCell className="max-w-md truncate text-xs text-muted-foreground" title={payload}>
                      {payload}
                    </TableCell>
                  </TableRow>
                );
              })
            )}
          </TableBody>
        </Table>
        <Pagination page={page} total={total} hrefFor={(n) => `/admin${withParams({ ...sp, tab: "audit" }, { page: n === 1 ? null : n })}`} />
      </CardContent>
    </Card>
  );
}
