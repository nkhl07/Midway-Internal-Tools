import { signOut } from "@/auth";
import { AppNav, type NavItem } from "@/components/app-nav";
import { Button } from "@/components/ui/button";
import { requireUser } from "@/server/auth/session";

async function signOutAction() {
  "use server";
  await signOut({ redirectTo: "/login" });
}

export default async function AppLayout({ children }: LayoutProps<"/">) {
  const user = await requireUser();
  const items: NavItem[] = [
    { href: "/pipeline", label: "Pipeline" },
    { href: "/my-queue", label: "My queue" },
    { href: "/emails", label: "Emails" },
    { href: "/source", label: "Source" },
    { href: "/dashboard", label: "Dashboard" },
    ...(user.role === "ADMIN" ? [{ href: "/admin", label: "Admin" }] : []),
  ];
  return (
    <div className="flex min-h-screen">
      <aside className="sticky top-0 flex h-screen w-52 shrink-0 flex-col gap-6 border-r bg-sidebar p-3">
        <div className="px-2.5 pt-1">
          <p className="text-sm font-semibold">Midway Outreach</p>
          <p className="text-xs text-muted-foreground">Midway Ventures @ VT</p>
        </div>
        <AppNav items={items} />
        <div className="mt-auto flex flex-col gap-2 border-t px-2.5 pt-3">
          <div className="min-w-0">
            <p className="truncate text-sm font-medium">{user.name}</p>
            <p className="truncate text-xs text-muted-foreground">
              {user.role === "ADMIN" ? "Admin" : "Sender"} · {user.email}
            </p>
          </div>
          <form action={signOutAction}>
            <Button type="submit" variant="outline" size="sm" className="w-full">
              Sign out
            </Button>
          </form>
        </div>
      </aside>
      <main className="min-w-0 flex-1 p-6">{children}</main>
    </div>
  );
}
