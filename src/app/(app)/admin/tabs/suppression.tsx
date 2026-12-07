import Link from "next/link";
import { ActionButton } from "@/components/action-button";
import { ActionForm } from "@/components/action-form";
import { FilterField, FilterForm } from "@/components/filter-form";
import { ExportLink, PAGE_SIZE, Pagination } from "@/components/list-controls";
import { NativeSelect } from "@/components/native-select";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { formatDate, formatNumber } from "@/lib/format";
import { suppressedInSequence } from "@/server/admin/suppression";
import { SUPPRESSION_REASON_LABEL, suppressionWhere } from "@/server/admin/queries";
import { prisma } from "@/server/db";
import { parsePage, withParams, type SearchParams } from "@/server/pipeline/query";
import { addSuppressionAction, importSuppressionAction, removeSuppressionAction } from "../actions";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? (v[0] ?? "") : (v ?? "")).trim();

function ReasonSelect({ id }: { id: string }) {
  return (
    <NativeSelect id={id} name="reason" defaultValue="MANUAL">
      <option value="MANUAL">Added by hand</option>
      <option value="EXISTING_CLIENT">Existing client</option>
      <option value="NOT_INTERESTED">Not interested</option>
      <option value="UNSUBSCRIBED">Asked to unsubscribe</option>
    </NativeSelect>
  );
}

export async function SuppressionTab({ sp }: { sp: SearchParams }) {
  const where = suppressionWhere(sp);
  const page = parsePage(sp);
  const [total, all, entries, stillRunning] = await Promise.all([
    prisma.suppression.count({ where }),
    prisma.suppression.count(),
    prisma.suppression.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "asc" }], skip: (page - 1) * PAGE_SIZE, take: PAGE_SIZE, include: { addedBy: { select: { name: true } } } }),
    suppressedInSequence(prisma),
  ]);
  const filtered = !!(one(sp.q) || one(sp.reason));

  return (
    <div className="flex flex-col gap-6">
      {stillRunning.length > 0 ? (
        <Alert variant="destructive">
          <AlertTitle>{stillRunning.length === 1 ? "1 suppressed person is still in a sequence" : `${stillRunning.length} suppressed people are still in a sequence`}</AlertTitle>
          <AlertDescription>
            They were enrolled before they were added to this list. Open each one and stop their sequence:{" "}
            {stillRunning.slice(0, 10).map((s, i) => (
              <span key={s.prospectId}>
                {i > 0 ? ", " : ""}
                <Link href={`/prospects/${s.prospectId}`} className="font-medium underline underline-offset-2">
                  {s.name || s.email}
                </Link>
              </span>
            ))}
            {stillRunning.length > 10 ? ` and ${stillRunning.length - 10} more` : ""}.
          </AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Suppression list</CardTitle>
          <CardDescription>
            {formatNumber(all)} {all === 1 ? "entry" : "entries"}. Nobody on this list can be claimed or enrolled, by any member. A domain blocks everyone at that company. Unsubscribes, bounces and &quot;not interested&quot; replies are added automatically.
          </CardDescription>
          <CardAction>
            <ExportLink href={`/admin/export${withParams({ what: "suppression", q: one(sp.q), reason: one(sp.reason) }, {})}`} />
          </CardAction>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <FilterForm hidden={{ tab: "suppression" }}>
            <FilterField label="Search" htmlFor="s-q" className="w-64">
              <Input id="s-q" name="q" type="search" defaultValue={one(sp.q)} placeholder="Email or domain" />
            </FilterField>
            <FilterField label="Reason" htmlFor="s-reason" className="w-44">
              <NativeSelect id="s-reason" name="reason" defaultValue={one(sp.reason)}>
                <option value="">Any reason</option>
                {Object.entries(SUPPRESSION_REASON_LABEL).map(([value, label]) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </NativeSelect>
            </FilterField>
            <Button type="submit" variant="secondary">
              Apply
            </Button>
            {filtered ? (
              <Button asChild variant="ghost">
                <Link href="/admin?tab=suppression">Clear filters</Link>
              </Button>
            ) : null}
          </FilterForm>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Email or domain</TableHead>
                <TableHead>Reason</TableHead>
                <TableHead>Note</TableHead>
                <TableHead>Added</TableHead>
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {entries.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="h-20 text-center text-muted-foreground">
                    {filtered ? "Nothing matches these filters." : "The list is empty."}
                  </TableCell>
                </TableRow>
              ) : (
                entries.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell>
                      <span className="font-medium">{s.value}</span>
                      {s.type === "DOMAIN" ? <Badge variant="outline" className="ml-2">Whole domain</Badge> : null}
                    </TableCell>
                    <TableCell>{SUPPRESSION_REASON_LABEL[s.reason]}</TableCell>
                    <TableCell className="max-w-72 text-sm whitespace-normal text-muted-foreground">{s.note ?? ""}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {formatDate(s.createdAt)} · {s.addedBy?.name ?? "Sync"}
                    </TableCell>
                    <TableCell className="text-right">
                      {s.reason === "UNSUBSCRIBED" ? (
                        <span className="text-xs text-muted-foreground" title="An opt-out has to be honoured permanently.">
                          Permanent
                        </span>
                      ) : (
                        <ActionButton size="sm" variant="ghost" action={removeSuppressionAction.bind(null, s.id)} confirm={`Remove ${s.value} from the suppression list? Members will be able to email ${s.type === "DOMAIN" ? "people there" : "them"} again.`}>
                          Remove
                        </ActionButton>
                      )}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
          <Pagination page={page} total={total} hrefFor={(n) => `/admin${withParams({ ...sp, tab: "suppression" }, { page: n === 1 ? null : n })}`} />
        </CardContent>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Add one</CardTitle>
            <CardDescription>An email address blocks one person. A domain (company.com) blocks everyone at that company.</CardDescription>
          </CardHeader>
          <CardContent>
            <ActionForm action={addSuppressionAction} submitLabel="Add to list" pendingLabel="Adding…">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sup-value">Email or domain</Label>
                <Input id="sup-value" name="value" required maxLength={200} autoComplete="off" placeholder="name@company.com or company.com" />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sup-reason">Reason</Label>
                <ReasonSelect id="sup-reason" />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sup-note">Note (optional)</Label>
                <Input id="sup-note" name="note" maxLength={300} autoComplete="off" />
              </div>
            </ActionForm>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Import a CSV</CardTitle>
            <CardDescription>One email or domain per row, in the first column. A header row is fine; a second column is kept as a note. Entries already on the list are skipped, so importing the same file twice is safe.</CardDescription>
          </CardHeader>
          <CardContent>
            <ActionForm action={importSuppressionAction} submitLabel="Import" pendingLabel="Importing…">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sup-file">CSV file (up to 900 KB)</Label>
                <Input id="sup-file" name="file" type="file" accept=".csv,text/csv,text/plain" />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sup-pasted">Or paste a list</Label>
                <Textarea id="sup-pasted" name="pasted" rows={3} placeholder={"ceo@client.com\nclient-two.com"} />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="sup-import-reason">Reason for every row</Label>
                <ReasonSelect id="sup-import-reason" />
              </div>
            </ActionForm>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
