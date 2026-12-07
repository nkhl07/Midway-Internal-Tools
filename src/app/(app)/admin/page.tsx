import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { cn } from "@/lib/utils";
import { requireAdmin } from "@/server/auth/session";
import { prisma } from "@/server/db";
import { MembersTab } from "./tabs/members";
import { ComplianceTab, RulesTab } from "./tabs/rules";
import { SuppressionTab } from "./tabs/suppression";
import { ApolloTab, AuditTab, ConflictsTab } from "./tabs/system";

export const metadata = { title: "Admin" };

const TABS = [
  { id: "members", label: "Members" },
  { id: "suppression", label: "Suppression list" },
  { id: "rules", label: "Company rules" },
  { id: "compliance", label: "Compliance" },
  { id: "conflicts", label: "Conflicts" },
  { id: "apollo", label: "Apollo and sync" },
  { id: "audit", label: "Audit log" },
] as const;
type TabId = (typeof TABS)[number]["id"];

export default async function AdminPage(props: PageProps<"/admin">) {
  const user = await requireAdmin();
  const sp = await props.searchParams;
  const tab: TabId = TABS.find((t) => t.id === sp.tab)?.id ?? "members";
  const [openConflicts, failed] = await Promise.all([prisma.conflict.count({ where: { resolved: false } }), prisma.enrollment.count({ where: { status: "FAILED" } })]);
  const needsLook = openConflicts + failed;

  return (
    <>
      <PageHeader title="Admin" description="Who can sign in and send, who must never be emailed, the rules for claiming, and what Apollo reports." />
      <nav className="mb-6 flex flex-wrap gap-1 border-b" aria-label="Admin sections">
        {TABS.map((t) => (
          <Link
            key={t.id}
            href={t.id === "members" ? "/admin" : `/admin?tab=${t.id}`}
            aria-current={tab === t.id ? "page" : undefined}
            className={cn(
              "-mb-px inline-flex items-center gap-1.5 border-b-2 px-3 py-2 text-sm transition-colors",
              tab === t.id ? "border-foreground font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {t.label}
            {t.id === "conflicts" && needsLook > 0 ? <span className="rounded-full bg-destructive/10 px-1.5 text-xs font-medium text-destructive tabular-nums">{needsLook}</span> : null}
          </Link>
        ))}
      </nav>
      {tab === "members" ? <MembersTab user={user} /> : null}
      {tab === "suppression" ? <SuppressionTab sp={sp} /> : null}
      {tab === "rules" ? <RulesTab sp={sp} /> : null}
      {tab === "compliance" ? <ComplianceTab /> : null}
      {tab === "conflicts" ? <ConflictsTab /> : null}
      {tab === "apollo" ? <ApolloTab /> : null}
      {tab === "audit" ? <AuditTab sp={sp} /> : null}
    </>
  );
}
