import Link from "next/link";
import { signOut } from "@/auth";
import { AppNav, type NavItem } from "@/components/app-nav";
import { SyncStatus } from "@/components/sync-status";
import { Button } from "@/components/ui/button";
import { plural } from "@/lib/format";
import { requireUser } from "@/server/auth/session";
import { prisma } from "@/server/db";
import { apolloRunMode } from "@/server/env";
import { getSyncStatus } from "@/server/sync/status";

async function signOutAction() {
  "use server";
  await signOut({ redirectTo: "/login" });
}

export default async function AppLayout({ children }: LayoutProps<"/">) {
  const user = await requireUser();
  const isAdmin = user.role === "ADMIN";
  const [sync, openConflicts] = await Promise.all([getSyncStatus(prisma), isAdmin ? prisma.conflict.count({ where: { resolved: false } }) : Promise.resolve(0)]);
  const mode = apolloRunMode();
  const modeNotice =
    mode === "mock"
      ? "Mock mode: Apollo is simulated with sample data. Nothing is sent and no credits are spent."
      : mode === "dry-run"
        ? "Dry run: searches and sync use the real Apollo account, but contacts are not created and nobody is enrolled. Enrollments are only recorded here."
        : null;
  const items: NavItem[] = [
    { href: "/pipeline", label: "Pipeline" },
    { href: "/my-queue", label: "My queue" },
    { href: "/emails", label: "Emails" },
    { href: "/source", label: "Source" },
    { href: "/dashboard", label: "Dashboard" },
    ...(isAdmin ? [{ href: "/admin", label: "Admin" }] : []),
  ];
  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 flex h-screen w-52 shrink-0 flex-col gap-6 border-r bg-sidebar p-3">
        <div className="px-2.5 pt-1">
          <p className="text-sm font-semibold">Midway Outreach</p>
          <p className="text-xs text-muted-foreground">Midway Ventures @ VT</p>
        </div>
        <AppNav items={items} />
        <div className="mt-auto flex flex-col gap-3">
          <SyncStatus status={sync} />
          <div className="flex flex-col gap-2 border-t px-2.5 pt-3">
            <div className="min-w-0">
              <p className="truncate text-sm font-medium">{user.name}</p>
              <p className="truncate text-xs text-muted-foreground">
                {isAdmin ? "Admin" : "Sender"} · {user.email}
              </p>
            </div>
            <form action={signOutAction}>
              <Button type="submit" variant="outline" size="sm" className="w-full">
                Sign out
              </Button>
            </form>
          </div>
        </div>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        {modeNotice ? <p className="border-b bg-muted px-6 py-1.5 text-xs text-muted-foreground">{modeNotice}</p> : null}
        {openConflicts > 0 ? (
          <p role="alert" className="border-b border-destructive/30 bg-destructive/10 px-6 py-2 text-sm text-destructive">
            {plural(openConflicts, "conflict")} to review: someone was enrolled outside this app, or is in more than one sequence.{" "}
            <Link href="/admin?tab=conflicts" className="font-medium underline underline-offset-2">
              Review
            </Link>
          </p>
        ) : null}
        <main className="min-w-0 flex-1 p-6">{children}</main>
      </div>
    </div>
  );
}
