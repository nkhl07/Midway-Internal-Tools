import Link from "next/link";
import { DataTable, type DataColumn, type DataRow } from "@/components/data-table";
import { FilterField, FilterForm } from "@/components/filter-form";
import { ExportLink, PAGE_SIZE, Pagination } from "@/components/list-controls";
import { Engagement, MessageStatusBadge } from "@/components/message-status";
import { NativeSelect } from "@/components/native-select";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatDateTime } from "@/lib/format";
import { requireUser } from "@/server/auth/session";
import { prisma } from "@/server/db";
import { EMAIL_SORTS, emailWhere, ENGAGEMENT_LABEL, MESSAGE_STATUS_LABEL, parseEmailFilters, type EmailSort } from "@/server/pipeline/emails-query";
import { fullName, parsePage, parseSort, withParams } from "@/server/pipeline/query";

export const metadata = { title: "Emails" };

const COLUMNS: DataColumn[] = [
  { id: "to", header: "To", sortable: true },
  { id: "sequence", header: "Sequence", sortable: true },
  { id: "step", header: "Step", sortable: true, align: "right" },
  { id: "subject", header: "Subject" },
  { id: "status", header: "Status", sortable: true },
  { id: "engagement", header: "Response" },
  { id: "sender", header: "Sent by" },
  { id: "when", header: "Sent", sortable: true },
];

export default async function EmailsPage(props: PageProps<"/emails">) {
  const user = await requireUser();
  const sp = await props.searchParams;
  const filters = parseEmailFilters(sp);
  const sort = parseSort(sp, Object.keys(EMAIL_SORTS) as EmailSort[], { id: "when", desc: true });
  const page = parsePage(sp);
  const where = emailWhere(filters, user.id);

  const [total, messages, members, sequences, focus] = await Promise.all([
    prisma.emailMessage.count({ where }),
    prisma.emailMessage.findMany({
      where,
      orderBy: EMAIL_SORTS[sort.id](sort.desc ? "desc" : "asc"),
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE,
      include: {
        prospect: { select: { id: true, firstName: true, lastName: true, lastNameObfuscated: true, company: { select: { name: true } } } },
        sequence: { select: { name: true } },
        sender: { select: { name: true } },
      },
    }),
    prisma.user.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true } }),
    prisma.sequence.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true, archived: true } }),
    filters.prospectId ? prisma.prospect.findUnique({ where: { id: filters.prospectId }, select: { id: true, firstName: true, lastName: true, lastNameObfuscated: true } }) : null,
  ]);
  const anyFilter = !!(filters.q || filters.status || filters.sequenceId || filters.sender || filters.engagement || filters.prospectId);

  const rows: DataRow[] = messages.map((m) => ({
    id: m.id,
    cells: {
      to: m.prospect ? (
        <>
          <Link href={`/prospects/${m.prospect.id}`} className="font-medium hover:underline">
            {fullName(m.prospect)}
          </Link>
          <div className="text-xs text-muted-foreground">
            {m.toEmail}
            {m.prospect.company ? ` · ${m.prospect.company.name}` : ""}
          </div>
        </>
      ) : (
        <>
          <span className="font-medium">{m.toEmail}</span>
          <div className="text-xs text-muted-foreground">Not matched to a prospect yet</div>
        </>
      ),
      sequence: <span className="block max-w-48 truncate">{m.sequence?.name ?? ""}</span>,
      step: m.stepNumber ?? "",
      subject: (
        <span className="block max-w-72 truncate" title={m.subject ?? undefined}>
          {m.subject ?? ""}
        </span>
      ),
      status: (
        <>
          <MessageStatusBadge status={m.status} />
          {m.notSentReason ? <div className="mt-0.5 max-w-48 truncate text-xs text-muted-foreground" title={m.notSentReason}>{m.notSentReason}</div> : null}
        </>
      ),
      engagement: <Engagement m={m} />,
      sender: (
        <>
          {m.sender?.name ?? <span className="text-muted-foreground">Unmapped</span>}
          {m.fromEmail ? <div className="text-xs text-muted-foreground">{m.fromEmail}</div> : null}
        </>
      ),
      when: m.sentAt ? formatDateTime(m.sentAt) : m.scheduledAt && (m.status === "SCHEDULED" || m.status === "DRAFTED") ? <span className="text-muted-foreground">Due {formatDateTime(m.scheduledAt)}</span> : "",
    },
  }));

  return (
    <>
      <PageHeader
        title="Emails"
        description="Every outreach email Apollo has sent or scheduled for the club, including sequences set up directly in Apollo."
        actions={<ExportLink href={`/emails/export${withParams(sp, { page: null })}`} />}
      />
      <FilterForm className="mb-5" hidden={{ sort: typeof sp.sort === "string" ? sp.sort : undefined, dir: typeof sp.dir === "string" ? sp.dir : undefined, prospect: filters.prospectId || undefined }}>
        <FilterField label="Search" htmlFor="f-q" className="w-56">
          <Input id="f-q" name="q" type="search" defaultValue={filters.q} placeholder="Recipient, company or subject" />
        </FilterField>
        <FilterField label="Status" htmlFor="f-status" className="w-36">
          <NativeSelect id="f-status" name="status" defaultValue={filters.status}>
            <option value="">Any status</option>
            {Object.entries(MESSAGE_STATUS_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </NativeSelect>
        </FilterField>
        <FilterField label="Response" htmlFor="f-engagement" className="w-40">
          <NativeSelect id="f-engagement" name="engagement" defaultValue={filters.engagement}>
            <option value="">Any</option>
            {Object.entries(ENGAGEMENT_LABEL).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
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
                {s.archived ? " (archived)" : ""}
              </option>
            ))}
          </NativeSelect>
        </FilterField>
        <FilterField label="Sent by" htmlFor="f-sender" className="w-40">
          <NativeSelect id="f-sender" name="sender" defaultValue={filters.sender}>
            <option value="">Anyone</option>
            <option value="me">Me</option>
            {members.filter((m) => m.id !== user.id).map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </NativeSelect>
        </FilterField>
        <Button type="submit" variant="secondary">
          Apply
        </Button>
        {anyFilter ? (
          <Button asChild variant="ghost">
            <Link href="/emails">Clear filters</Link>
          </Button>
        ) : null}
      </FilterForm>
      {focus ? (
        <p className="mb-3 text-sm">
          Showing emails to{" "}
          <Link href={`/prospects/${focus.id}`} className="font-medium underline underline-offset-2">
            {fullName(focus)}
          </Link>{" "}
          only.
        </p>
      ) : null}
      <div className="flex flex-col gap-3">
        <DataTable columns={COLUMNS} rows={rows} sort={sort} empty={anyFilter ? "No emails match these filters." : "No emails yet. They appear here after the first sync following an enrollment."} />
        <Pagination page={page} total={total} hrefFor={(n) => `/emails${withParams(sp, { page: n === 1 ? null : n })}`} />
      </div>
    </>
  );
}
