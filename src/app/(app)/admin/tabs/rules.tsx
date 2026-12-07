import Link from "next/link";
import { ActionButton } from "@/components/action-button";
import { ActionForm, InlineSelect } from "@/components/action-form";
import { FilterField, FilterForm } from "@/components/filter-form";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { formatNumber } from "@/lib/format";
import { SENIORITIES } from "@/server/apollo/client";
import { prisma } from "@/server/db";
import type { SearchParams } from "@/server/pipeline/query";
import { getRules } from "@/server/settings";
import { reassignCompanyAction, saveComplianceAction, saveRulesAction, setCompanyDncAction } from "../actions";

const SENIORITY_LABEL: Record<(typeof SENIORITIES)[number], string> = {
  owner: "Owner",
  founder: "Founder",
  c_suite: "C-suite",
  partner: "Partner",
  vp: "VP",
  head: "Head of",
  director: "Director",
  manager: "Manager",
  senior: "Senior",
  entry: "Entry level",
  intern: "Intern",
};

const checkboxClass = "size-4 rounded border-input accent-primary";

function SeniorityPicker({ name, legend, selected }: { name: string; legend: string; selected: readonly string[] }) {
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1 text-sm font-medium">{legend}</legend>
      <div className="flex flex-wrap gap-x-4 gap-y-2">
        {SENIORITIES.map((s) => (
          <label key={s} className="flex items-center gap-1.5 text-sm">
            <input type="checkbox" name={name} value={s} defaultChecked={selected.includes(s)} className={checkboxClass} />
            {SENIORITY_LABEL[s]}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function NumberField({ id, label, value, min, max, step, hint }: { id: string; label: string; value: number; min: number; max: number; step?: number; hint?: string }) {
  return (
    <div className="flex w-40 flex-col gap-1.5">
      <Label htmlFor={`rule-${id}`}>{label}</Label>
      <Input id={`rule-${id}`} name={id} type="number" min={min} max={max} step={step ?? 1} defaultValue={value} required />
      {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

export async function RulesTab({ sp }: { sp: SearchParams }) {
  const q = (typeof sp.company === "string" ? sp.company : "").trim().slice(0, 100);
  const [rules, members, companies] = await Promise.all([
    getRules(prisma),
    prisma.user.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    prisma.company.findMany({
      where: q ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { domain: { contains: q.toLowerCase() } }] } : { OR: [{ ownerUserId: { not: null } }, { doNotContact: true }] },
      orderBy: [{ ownedAt: { sort: "desc", nulls: "last" } }, { name: "asc" }],
      take: 50,
      include: { owner: { select: { id: true, name: true, active: true } }, _count: { select: { prospects: true } } },
    }),
  ]);

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Who can be contacted</CardTitle>
          <CardDescription>These rules are checked every time someone claims or enrolls a prospect, so a change applies from the next claim. Prospects already in a sequence are not affected.</CardDescription>
        </CardHeader>
        <CardContent>
          <ActionForm action={saveRulesAction} submitLabel="Save rules">
            <div className="grid gap-6 lg:grid-cols-2">
              <div className="flex flex-col gap-4">
                <h3 className="text-sm font-semibold">Smaller startups</h3>
                <div className="flex flex-wrap gap-3">
                  <NumberField id="smallMin" label="From (employees)" value={rules.sizeBuckets.SMALL.min} min={1} max={1_000_000} />
                  <NumberField id="smallMax" label="To (employees)" value={rules.sizeBuckets.SMALL.max} min={1} max={1_000_000} />
                </div>
                <SeniorityPicker name="senioritySmall" legend="Seniorities that may be contacted" selected={rules.seniorities.SMALL} />
              </div>
              <div className="flex flex-col gap-4">
                <h3 className="text-sm font-semibold">Larger startups</h3>
                <div className="flex flex-wrap gap-3">
                  <NumberField id="largeMin" label="From (employees)" value={rules.sizeBuckets.LARGE.min} min={1} max={1_000_000} />
                  <NumberField id="largeMax" label="To (employees)" value={rules.sizeBuckets.LARGE.max} min={1} max={1_000_000} />
                </div>
                <SeniorityPicker name="seniorityLarge" legend="Seniorities that may be contacted" selected={rules.seniorities.LARGE} />
              </div>
            </div>
            <div className="mt-2 flex flex-wrap gap-3 border-t pt-4">
              <NumberField id="maxPerCompany" label="People per company" value={rules.maxActiveProspectsPerCompany} min={1} max={20} hint="Claimed or in a sequence at the same time." />
              <NumberField id="sourcePerCompany" label="Sourced per company" value={rules.prospectsPerCompanyWhenSourcing} min={1} max={25} hint="People a search saves for each company." />
              <NumberField id="bounceWarning" label="Bounce warning (%)" value={Math.round(rules.bounceRateWarning * 1000) / 10} min={0} max={100} step={0.1} hint="The dashboard warns above this." />
            </div>
            <div className="flex flex-col gap-2">
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" name="enforceOwnership" defaultChecked={rules.enforceCompanyOwnership} className={`${checkboxClass} mt-0.5`} />
                <span>
                  One sender per company
                  <span className="block text-xs text-muted-foreground">The first sender to enroll someone at a company owns it. Others are blocked there until an admin reassigns it below.</span>
                </span>
              </label>
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" name="requireVerified" defaultChecked={rules.requireVerifiedEmail} className={`${checkboxClass} mt-0.5`} />
                <span>
                  Only email addresses Apollo has verified
                  <span className="block text-xs text-muted-foreground">Turning this off allows unverified addresses and usually raises the bounce rate.</span>
                </span>
              </label>
            </div>
          </ActionForm>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Company ownership</CardTitle>
          <CardDescription>{q ? `Companies matching "${q}".` : "Companies that have an owner or are marked do not contact. Search to find any other company."} Up to 50 are shown.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <FilterForm hidden={{ tab: "rules" }}>
            <FilterField label="Find a company" htmlFor="c-q" className="w-64">
              <Input id="c-q" name="company" type="search" defaultValue={q} placeholder="Name or domain" />
            </FilterField>
            <Button type="submit" variant="secondary">
              Search
            </Button>
            {q ? (
              <Button asChild variant="ghost">
                <Link href="/admin?tab=rules">Clear</Link>
              </Button>
            ) : null}
          </FilterForm>
          {companies.length === 0 ? (
            <p className="text-sm text-muted-foreground">{q ? "No company matches." : "No company has an owner yet. Ownership starts with the first enrollment at a company."}</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Company</TableHead>
                  <TableHead className="text-right">Prospects</TableHead>
                  <TableHead>Owner</TableHead>
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {companies.map((c) => (
                  <TableRow key={c.id}>
                    <TableCell>
                      <span className="font-medium">{c.name}</span>
                      <span className="text-muted-foreground"> · {c.domain ?? "no domain"}</span>
                      {c.doNotContact ? <Badge variant="destructive" className="ml-2">Do not contact</Badge> : null}
                    </TableCell>
                    <TableCell className="text-right tabular-nums">{formatNumber(c._count.prospects)}</TableCell>
                    <TableCell>
                      <InlineSelect
                        label={`Owner of ${c.name}`}
                        value={c.owner?.id ?? ""}
                        options={[
                          { value: "", label: "Nobody (first to enroll owns it)" },
                          ...members.map((m) => ({ value: m.id, label: m.name })),
                          ...(c.owner && !c.owner.active ? [{ value: c.owner.id, label: `${c.owner.name} (inactive)` }] : []),
                        ]}
                        action={reassignCompanyAction.bind(null, c.id)}
                      />
                    </TableCell>
                    <TableCell className="text-right">
                      {c.doNotContact ? (
                        <ActionButton size="sm" variant="ghost" action={setCompanyDncAction.bind(null, c.id, false)}>
                          Allow contact
                        </ActionButton>
                      ) : (
                        <ActionButton size="sm" variant="ghost" action={setCompanyDncAction.bind(null, c.id, true)} confirm={`Mark ${c.name} as do not contact? Nobody there can be claimed or enrolled.`}>
                          Mark do not contact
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
  );
}

export async function ComplianceTab() {
  const [rules, sequences] = await Promise.all([getRules(prisma), prisma.sequence.findMany({ where: { archived: false }, orderBy: [{ active: "desc" }, { name: "asc" }], include: { _count: { select: { enrollments: true } } } })]);
  const c = rules.compliance;
  const complete = c.realSenderIdentity && c.physicalMailingAddress && c.workingOptOutLine;
  const missing = sequences.filter((s) => s.hasOptOutText === false);

  return (
    <div className="flex flex-col gap-6">
      {missing.length > 0 ? (
        <Alert variant="destructive">
          <AlertTitle>{missing.length === 1 ? "1 sequence has no opt-out wording" : `${missing.length} sequences have no opt-out wording`}</AlertTitle>
          <AlertDescription>
            The sync found no unsubscribe or opt-out line in recent emails from: {missing.map((s) => s.name).join(", ")}. Add one to the templates in Apollo before enrolling more people.
          </AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Sequence template checklist</CardTitle>
          <CardDescription>
            US law (CAN-SPAM) requires every commercial email to say who it is from, include a physical mailing address, and offer a working way to opt out. Tick each item once you have checked every active sequence template in Apollo.
            {complete ? "" : " Until all three are ticked, members see a reminder when they enroll."}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ActionForm action={saveComplianceAction} submitLabel="Save checklist">
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" name="realSenderIdentity" defaultChecked={c.realSenderIdentity} className={`${checkboxClass} mt-0.5`} />
              <span>
                Real sender identity
                <span className="block text-xs text-muted-foreground">Each email is sent from a member&apos;s own name and mailbox, with a subject line that matches the content, and says it comes from Midway Ventures at Virginia Tech.</span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" name="physicalMailingAddress" defaultChecked={c.physicalMailingAddress} className={`${checkboxClass} mt-0.5`} />
              <span>
                Physical mailing address
                <span className="block text-xs text-muted-foreground">Every template&apos;s signature includes the club&apos;s postal address (a registered PO box is fine).</span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" name="workingOptOutLine" defaultChecked={c.workingOptOutLine} className={`${checkboxClass} mt-0.5`} />
              <span>
                Working opt-out line
                <span className="block text-xs text-muted-foreground">Every template ends with a clear way to stop further emails (Apollo&apos;s unsubscribe link, or &quot;reply &apos;no thanks&apos; and I won&apos;t email again&quot;), and opt-outs are honoured.</span>
              </span>
            </label>
            <div className="flex max-w-xl flex-col gap-1.5">
              <Label htmlFor="mailingAddress">Mailing address used in templates</Label>
              <Textarea id="mailingAddress" name="mailingAddress" rows={2} maxLength={300} defaultValue={c.mailingAddress} placeholder="Midway Ventures, …, Blacksburg, VA 24061" />
            </div>
          </ActionForm>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Opt-out wording by sequence</CardTitle>
          <CardDescription>After each sync, the latest sent emails of every sequence are checked for unsubscribe or opt-out wording. This catches a missing line; it can&apos;t confirm the address or the sender details, so the checklist above still matters.</CardDescription>
        </CardHeader>
        <CardContent>
          {sequences.length === 0 ? (
            <p className="text-sm text-muted-foreground">No sequences yet. They appear after the first sync.</p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Sequence</TableHead>
                  <TableHead>In Apollo</TableHead>
                  <TableHead className="text-right">People enrolled</TableHead>
                  <TableHead>Opt-out wording</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sequences.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell className="font-medium">{s.name}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">{s.active ? "Active" : "Inactive"}</TableCell>
                    <TableCell className="text-right tabular-nums">{formatNumber(s._count.enrollments)}</TableCell>
                    <TableCell>{s.hasOptOutText === true ? <Badge variant="secondary">Found</Badge> : s.hasOptOutText === false ? <Badge variant="destructive">Missing</Badge> : <span className="text-sm text-muted-foreground">Not checked yet (no sent emails)</span>}</TableCell>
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
