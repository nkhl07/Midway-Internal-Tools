import Link from "next/link";
import { DataTable, type DataColumn, type DataRow } from "@/components/data-table";
import { FilterField, FilterForm } from "@/components/filter-form";
import { ExportLink, PAGE_SIZE, Pagination } from "@/components/list-controls";
import { NativeSelect } from "@/components/native-select";
import { PageHeader } from "@/components/page-header";
import { StageBadge } from "@/components/stage-badge";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatDate, formatNumber, timeAgo } from "@/lib/format";
import { manualTargets } from "@/lib/stage-rules";
import { EXIT_STAGES, STAGE_LABEL, STAGE_ORDER, type Stage } from "@/lib/stages";
import { cn } from "@/lib/utils";
import { requireUser } from "@/server/auth/session";
import { prisma } from "@/server/db";
import { fullName, parsePage, parseProspectFilters, parseSort, PROSPECT_SORTS, prospectWhere, withParams, type ProspectSort } from "@/server/pipeline/query";
import { Board, type BoardCard, type BoardGroup } from "./board";

export const metadata = { title: "Pipeline" };

/** Cards shown per board column; the rest are one click away in the table. */
const CARDS_PER_COLUMN = 30;
const OUTREACH: Stage[] = ["SOURCED", "READY", "CLAIMED", "IN_SEQUENCE", "OPENED", "REPLIED"];
const AFTER_REPLY: Stage[] = ["INTERESTED", "MEETING_BOOKED", "PROPOSAL_SENT", "WON", "LOST"];

const COLUMNS: DataColumn[] = [
  { id: "name", header: "Prospect", sortable: true },
  { id: "company", header: "Company", sortable: true },
  { id: "stage", header: "Stage", sortable: true },
  { id: "owner", header: "Owner", sortable: true },
  { id: "sequence", header: "Sequence" },
  { id: "email", header: "Email" },
  { id: "changed", header: "In stage since", sortable: true },
  { id: "added", header: "Added", sortable: true },
];

export default async function PipelinePage(props: PageProps<"/pipeline">) {
  const user = await requireUser();
  const sp = await props.searchParams;
  const view = sp.view === "table" ? "table" : "board";
  const filters = parseProspectFilters(sp);
  const now = new Date();

  const [members, sequences] = await Promise.all([
    prisma.user.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, active: true } }),
    prisma.sequence.findMany({ where: { archived: false }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
  ]);

  const anyFilter = !!(filters.q || filters.owner || filters.sequenceId || filters.size || (view === "table" && filters.stages.length));
  const exportHref = `/pipeline/export${withParams(sp, { page: null, view: null, ...(view === "board" ? { stage: null } : {}) })}`;

  const header = (
    <PageHeader
      title="Pipeline"
      description="Every prospect the club has found, and where each one stands."
      actions={
        <>
          <div className="inline-flex rounded-lg border p-0.5" role="group" aria-label="View">
            {(["board", "table"] as const).map((v) => (
              <Link
                key={v}
                href={`/pipeline${withParams(sp, { view: v === "board" ? null : v, page: null, sort: null, dir: null })}`}
                aria-current={view === v ? "true" : undefined}
                className={cn("rounded-md px-2.5 py-1 text-sm", view === v ? "bg-secondary font-medium text-secondary-foreground" : "text-muted-foreground hover:text-foreground")}
              >
                {v === "board" ? "Board" : "Table"}
              </Link>
            ))}
          </div>
          <ExportLink href={exportHref} />
        </>
      }
    />
  );

  const filterBar = (
    <FilterForm className="mb-5" hidden={{ view: view === "table" ? "table" : undefined, sort: view === "table" ? (typeof sp.sort === "string" ? sp.sort : undefined) : undefined, dir: view === "table" ? (typeof sp.dir === "string" ? sp.dir : undefined) : undefined }}>
      <FilterField label="Search" htmlFor="f-q" className="w-56">
        <Input id="f-q" name="q" type="search" defaultValue={filters.q} placeholder="Name, company or email" />
      </FilterField>
      <FilterField label="Owner" htmlFor="f-owner" className="w-40">
        <NativeSelect id="f-owner" name="owner" defaultValue={filters.owner}>
          <option value="">Anyone</option>
          <option value="me">Me</option>
          <option value="none">Unowned</option>
          {members.filter((m) => m.id !== user.id).map((m) => (
            <option key={m.id} value={m.id}>
              {m.name}
              {m.active ? "" : " (inactive)"}
            </option>
          ))}
        </NativeSelect>
      </FilterField>
      <FilterField label="Sequence" htmlFor="f-sequence" className="w-52">
        <NativeSelect id="f-sequence" name="sequence" defaultValue={filters.sequenceId}>
          <option value="">Any sequence</option>
          {sequences.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </NativeSelect>
      </FilterField>
      <FilterField label="Company size" htmlFor="f-size" className="w-40">
        <NativeSelect id="f-size" name="size" defaultValue={filters.size}>
          <option value="">Any size</option>
          <option value="SMALL">Smaller startups</option>
          <option value="LARGE">Larger startups</option>
        </NativeSelect>
      </FilterField>
      {view === "table" ? (
        <FilterField label="Stage" htmlFor="f-stage" className="w-44">
          <NativeSelect id="f-stage" name="stage" defaultValue={filters.stages.length === 1 ? filters.stages[0] : ""}>
            <option value="">Any stage</option>
            {STAGE_ORDER.map((s) => (
              <option key={s} value={s}>
                {STAGE_LABEL[s]}
              </option>
            ))}
          </NativeSelect>
        </FilterField>
      ) : null}
      <Button type="submit" variant="secondary">
        Apply
      </Button>
      {anyFilter ? (
        <Button asChild variant="ghost">
          <Link href={view === "table" ? "/pipeline?view=table" : "/pipeline"}>Clear filters</Link>
        </Button>
      ) : null}
    </FilterForm>
  );

  const denied =
    sp.denied === "admin" ? (
      <Alert className="mb-5">
        <AlertTitle>That page is for admins</AlertTitle>
        <AlertDescription>Ask an admin if you need a setting changed.</AlertDescription>
      </Alert>
    ) : null;

  if (view === "table") {
    const where = prospectWhere(filters, user.id);
    const sort = parseSort(sp, Object.keys(PROSPECT_SORTS) as ProspectSort[], { id: "changed", desc: true });
    const page = parsePage(sp);
    const [total, prospects] = await Promise.all([
      prisma.prospect.count({ where }),
      prisma.prospect.findMany({
        where,
        orderBy: PROSPECT_SORTS[sort.id](sort.desc ? "desc" : "asc"),
        skip: (page - 1) * PAGE_SIZE,
        take: PAGE_SIZE,
        include: { company: true, owner: { select: { name: true } }, claimSequence: { select: { name: true } }, enrollment: { select: { sequence: { select: { name: true } } } } },
      }),
    ]);
    const rows: DataRow[] = prospects.map((p) => ({
      id: p.id,
      cells: {
        name: (
          <>
            <Link href={`/prospects/${p.id}`} className="font-medium hover:underline">
              {fullName(p)}
            </Link>
            <div className="max-w-64 truncate text-xs text-muted-foreground">{p.title}</div>
          </>
        ),
        company: (
          <>
            <div className="max-w-52 truncate">{p.company?.name}</div>
            <div className="text-xs text-muted-foreground">
              {p.company ? [p.company.sizeBucket === "SMALL" ? "Smaller" : "Larger", p.company.employeeCount ? `${formatNumber(p.company.employeeCount)} employees` : null].filter(Boolean).join(" · ") : ""}
            </div>
          </>
        ),
        stage: <StageBadge stage={p.stage} />,
        owner: p.owner?.name ?? <span className="text-muted-foreground">Unowned</span>,
        sequence: <span className="block max-w-48 truncate">{p.enrollment?.sequence.name ?? p.claimSequence?.name ?? ""}</span>,
        email: p.email ?? <span className="text-muted-foreground">Not enriched</span>,
        changed: <span title={formatDate(p.stageChangedAt)}>{timeAgo(p.stageChangedAt, now)}</span>,
        added: formatDate(p.createdAt),
      },
    }));
    return (
      <>
        {header}
        {denied}
        {filterBar}
        <div className="flex flex-col gap-3">
          <DataTable columns={COLUMNS} rows={rows} sort={sort} empty={anyFilter ? "No prospects match these filters." : "No prospects yet. Find some under Source."} />
          <Pagination page={page} total={total} hrefFor={(n) => `/pipeline${withParams(sp, { page: n === 1 ? null : n })}`} />
        </div>
      </>
    );
  }

  // Board: stage columns ignore any stage filter left over from the table view.
  const where = prospectWhere(filters, user.id, { ignoreStage: true });
  const [counts, columns] = await Promise.all([
    prisma.prospect.groupBy({ by: ["stage"], where, _count: { _all: true } }),
    Promise.all(
      [...OUTREACH, ...AFTER_REPLY].map((stage) =>
        prisma.prospect.findMany({
          where: { AND: [where, { stage }] },
          orderBy: [{ stageChangedAt: "desc" }, { id: "asc" }],
          take: CARDS_PER_COLUMN,
          select: {
            id: true, firstName: true, lastName: true, lastNameObfuscated: true, title: true, stageChangedAt: true, ownerUserId: true,
            company: { select: { name: true } },
            owner: { select: { name: true } },
            claimSequence: { select: { name: true } },
            enrollment: { select: { senderUserId: true, sequence: { select: { name: true } } } },
          },
        }),
      ),
    ),
  ]);
  const totals = new Map(counts.map((c) => [c.stage, c._count._all]));
  const stageHref = (stage: Stage) => `/pipeline${withParams(sp, { view: "table", stage, page: null })}`;
  const isAdmin = user.role === "ADMIN";
  const toColumn = (stage: Stage, i: number) => ({
    stage,
    total: totals.get(stage) ?? 0,
    href: stageHref(stage),
    cards: (columns[i] ?? []).map(
      (p): BoardCard => ({
        id: p.id,
        name: fullName(p),
        title: p.title,
        company: p.company?.name ?? null,
        owner: p.owner?.name ?? null,
        sequence: p.enrollment?.sequence.name ?? p.claimSequence?.name ?? null,
        since: timeAgo(p.stageChangedAt, now),
        canMove: (isAdmin || p.ownerUserId === user.id || p.enrollment?.senderUserId === user.id) && manualTargets(stage).length > 0,
      }),
    ),
  });
  const groups: BoardGroup[] = [
    { title: "Outreach", hint: "Moves on its own as Apollo sends and the sync runs.", columns: OUTREACH.map((s, i) => toColumn(s, i)) },
    { title: "After a reply", hint: "Drag a card here, or use its menu, to record how the conversation goes.", columns: AFTER_REPLY.map((s, i) => toColumn(s, OUTREACH.length + i)) },
  ];
  const exits = EXIT_STAGES.map((stage) => ({ stage, total: totals.get(stage) ?? 0, href: stageHref(stage) }));
  const totalShown = [...totals.values()].reduce((a, b) => a + b, 0);

  return (
    <>
      {header}
      {denied}
      {filterBar}
      {totalShown === 0 ? (
        <p className="text-sm text-muted-foreground">{anyFilter ? "No prospects match these filters." : "No prospects yet. Find some under Source."}</p>
      ) : (
        <Board groups={groups} exits={exits} />
      )}
    </>
  );
}
