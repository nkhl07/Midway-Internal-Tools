import { ActionButton } from "@/components/action-button";
import { AutoRefresh } from "@/components/auto-refresh";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle, CardAction } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatDateTime, formatNumber, plural } from "@/lib/format";
import { requireUser } from "@/server/auth/session";
import { prisma } from "@/server/db";
import { getRules, type Rules } from "@/server/settings";
import { getCreditSnapshot, leadCreditsLeft } from "@/server/sync/usage";
import { describeFilters, parsePresetFilters } from "@/server/sourcing/filters";
import { archivePresetAction, cancelRunAction, startRunAction } from "./actions";
import { EnrichDialog, NewPresetDialog, NewSearchForm } from "./source-forms";

export const metadata = { title: "Source" };

const SENIORITY_LABEL: Record<string, string> = {
  owner: "Owner", founder: "Founder", c_suite: "C-suite", partner: "Partner", vp: "VP", head: "Head", director: "Director",
  manager: "Manager", senior: "Senior", entry: "Entry", intern: "Intern",
};

function bucketRule(rules: Rules, bucket: "SMALL" | "LARGE"): string {
  const r = rules.sizeBuckets[bucket];
  const who = rules.seniorities[bucket].map((s) => SENIORITY_LABEL[s] ?? s).join(", ");
  return `${formatNumber(r.min)} to ${formatNumber(r.max)} employees. Contacts: ${who}.`;
}

const STATUS: Record<string, { label: string; variant: "default" | "secondary" | "outline" | "destructive" }> = {
  PREVIEWING: { label: "Counting", variant: "secondary" },
  PREVIEWED: { label: "Ready to run", variant: "outline" },
  QUEUED: { label: "Queued", variant: "secondary" },
  RUNNING: { label: "Running", variant: "secondary" },
  SUCCEEDED: { label: "Done", variant: "default" },
  FAILED: { label: "Failed", variant: "destructive" },
  CANCELLED: { label: "Cancelled", variant: "outline" },
};

export default async function SourcePage() {
  const user = await requireUser();
  const [rules, presets, runs, month, creditSnapshot] = await Promise.all([
    getRules(prisma),
    prisma.searchPreset.findMany({ where: { active: true }, orderBy: { name: "asc" } }),
    prisma.searchRun.findMany({ orderBy: { createdAt: "desc" }, take: 25, include: { preset: true, startedBy: { select: { name: true } } } }),
    prisma.creditLedger.aggregate({ _sum: { creditsUsed: true }, where: { createdAt: { gte: new Date(new Date().getFullYear(), new Date().getMonth(), 1) } } }),
    getCreditSnapshot(prisma),
  ]);
  const creditsLeft = leadCreditsLeft(creditSnapshot);
  const runIds = runs.map((r) => r.id);
  const [byStage, waiting, inFlight] = await Promise.all([
    prisma.prospect.groupBy({ by: ["sourcedBySearchId", "stage"], where: { sourcedBySearchId: { in: runIds } }, _count: { _all: true } }),
    prisma.prospect.groupBy({ by: ["sourcedBySearchId"], where: { sourcedBySearchId: { in: runIds }, stage: "SOURCED", enrichRequestedAt: null, apolloPersonId: { not: null } }, _count: { _all: true } }),
    prisma.prospect.groupBy({ by: ["sourcedBySearchId"], where: { sourcedBySearchId: { in: runIds }, stage: "SOURCED", enrichRequestedAt: { not: null }, enrichedAt: null }, _count: { _all: true } }),
  ]);
  const stageCount = (runId: string, stages: string[]) =>
    byStage.filter((g) => g.sourcedBySearchId === runId && stages.includes(g.stage)).reduce((s, g) => s + g._count._all, 0);
  const waitingFor = (runId: string) => waiting.find((g) => g.sourcedBySearchId === runId)?._count._all ?? 0;
  const inFlightFor = (runId: string) => inFlight.find((g) => g.sourcedBySearchId === runId)?._count._all ?? 0;

  const busy = runs.some((r) => ["PREVIEWING", "QUEUED", "RUNNING"].includes(r.status)) || inFlight.length > 0;
  const presetOptions = presets.map((p) => ({
    id: p.id,
    name: p.name,
    summary: `${p.sizeBucket === "SMALL" ? "Smaller startups" : "Larger startups"}: ${bucketRule(rules, p.sizeBucket)} Filters: ${describeFilters(parsePresetFilters(p.filters))}.`,
  }));

  return (
    <>
      <AutoRefresh active={busy} />
      <PageHeader
        title="Source prospects"
        description="Find people at startups in Apollo, then reveal their business emails. Finding is nearly free; emails cost 1 credit each."
        actions={<span className="text-sm text-muted-foreground">Credits used this month: {formatNumber(Number(month._sum.creditsUsed ?? 0))}</span>}
      />

      <div className="flex flex-col gap-6">
        <Card>
          <CardHeader>
            <CardTitle>New search</CardTitle>
            <CardDescription>People already in the pipeline, and companies on the suppression list, are skipped.</CardDescription>
          </CardHeader>
          <CardContent>
            <NewSearchForm presets={presetOptions} />
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Searches</CardTitle>
            <CardDescription>Newly found people start as Sourced. Enrich them to get an email and make them Ready to claim.</CardDescription>
          </CardHeader>
          <CardContent>
            {runs.length === 0 ? (
              <p className="text-sm text-muted-foreground">No searches yet.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Search</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Companies matched</TableHead>
                    <TableHead className="text-right">Added / wanted</TableHead>
                    <TableHead className="text-right">Skipped</TableHead>
                    <TableHead>Emails</TableHead>
                    <TableHead className="text-right">Credits</TableHead>
                    <TableHead className="text-right">Next step</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {runs.map((run) => {
                    const status = STATUS[run.status] ?? { label: run.status, variant: "outline" as const };
                    const ready = stageCount(run.id, ["READY"]);
                    const unreachable = stageCount(run.id, ["UNREACHABLE", "DO_NOT_CONTACT"]);
                    const toEnrich = waitingFor(run.id);
                    const enriching = inFlightFor(run.id);
                    return (
                      <TableRow key={run.id}>
                        <TableCell>
                          <div className="font-medium">{run.preset.name.replace(/ \(removed .*\)$/, "")}</div>
                          <div className="text-xs text-muted-foreground">
                            {run.startedBy.name} · {formatDateTime(run.createdAt)}
                          </div>
                          {run.error && run.status !== "SUCCEEDED" ? <div className="mt-1 max-w-xs text-xs text-destructive">{run.error}</div> : null}
                        </TableCell>
                        <TableCell>
                          <Badge variant={status.variant}>{status.label}</Badge>
                        </TableCell>
                        <TableCell className="text-right tabular-nums">{run.previewTotal === null ? "" : formatNumber(run.previewTotal)}</TableCell>
                        <TableCell className="text-right tabular-nums">
                          {formatNumber(run.prospectsAdded)} / {formatNumber(run.targetCount)}
                        </TableCell>
                        <TableCell className="text-right text-xs text-muted-foreground tabular-nums">
                          {run.skippedExisting > 0 ? <div>{formatNumber(run.skippedExisting)} already known</div> : null}
                          {run.skippedSuppressed > 0 ? <div>{formatNumber(run.skippedSuppressed)} suppressed</div> : null}
                        </TableCell>
                        <TableCell className="text-xs">
                          {enriching > 0 ? <div>Enriching {formatNumber(enriching)}…</div> : null}
                          {ready > 0 ? <div>{formatNumber(ready)} ready</div> : null}
                          {unreachable > 0 ? <div className="text-muted-foreground">{formatNumber(unreachable)} no usable email</div> : null}
                          {toEnrich > 0 ? <div className="text-muted-foreground">{formatNumber(toEnrich)} not enriched</div> : null}
                        </TableCell>
                        <TableCell className="text-right tabular-nums">{formatNumber(Number(run.creditsUsed))}</TableCell>
                        <TableCell>
                          <div className="flex justify-end gap-2">
                            {run.status === "PREVIEWED" ? (
                              <>
                                <ActionButton size="sm" action={startRunAction.bind(null, run.id)} pendingLabel="Starting…">
                                  Run search
                                </ActionButton>
                                <ActionButton size="sm" variant="ghost" action={cancelRunAction.bind(null, run.id)}>
                                  Discard
                                </ActionButton>
                              </>
                            ) : null}
                            {run.status === "QUEUED" || run.status === "RUNNING" || run.status === "PREVIEWING" ? (
                              <ActionButton size="sm" variant="outline" action={cancelRunAction.bind(null, run.id)}>
                                Cancel
                              </ActionButton>
                            ) : null}
                            {toEnrich > 0 && ["SUCCEEDED", "CANCELLED", "FAILED"].includes(run.status) ? <EnrichDialog runId={run.id} available={toEnrich} creditsLeft={creditsLeft} /> : null}
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Presets</CardTitle>
            <CardDescription>
              Smaller startups: {bucketRule(rules, "SMALL")} Larger startups: {bucketRule(rules, "LARGE")}
              {user.role === "ADMIN" ? " Change these rules under Admin." : ""}
            </CardDescription>
            <CardAction>
              <NewPresetDialog smallRule={bucketRule(rules, "SMALL")} largeRule={bucketRule(rules, "LARGE")} />
            </CardAction>
          </CardHeader>
          <CardContent>
            {presets.length === 0 ? (
              <p className="text-sm text-muted-foreground">No presets saved.</p>
            ) : (
              <ul className="divide-y">
                {presets.map((p) => (
                  <li key={p.id} className="flex items-center justify-between gap-4 py-2.5">
                    <div className="min-w-0">
                      <p className="font-medium">{p.name}</p>
                      <p className="text-sm text-muted-foreground">
                        {p.sizeBucket === "SMALL" ? "Smaller startups" : "Larger startups"} · {describeFilters(parsePresetFilters(p.filters))}
                      </p>
                    </div>
                    <ActionButton size="sm" variant="ghost" action={archivePresetAction.bind(null, p.id)} confirm={`Remove the preset "${p.name}"? Past searches are kept.`}>
                      Remove
                    </ActionButton>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
        <p className="text-xs text-muted-foreground">{plural(runs.length, "search", "searches")} shown (latest 25).</p>
      </div>
    </>
  );
}
