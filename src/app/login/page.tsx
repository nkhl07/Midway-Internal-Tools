import { redirect } from "next/navigation";
import { AuthError } from "next-auth";
import { DEV_LOGIN_PROVIDER, signIn } from "@/auth";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { getCurrentUser } from "@/server/auth/session";
import { prisma } from "@/server/db";
import { getEnv } from "@/server/env";

export const metadata = { title: "Sign in" };

const ERRORS: Record<string, string> = {
  AccessDenied: "That Google account isn't on the member list. Ask an admin to add your email.",
  CredentialsSignin: "That member isn't on the list or has been deactivated.",
  // Auth.js reports every server-side failure as "Configuration"; the log says which.
  Configuration: "Sign-in failed on the server. An admin can find the reason in the web service's log, on a line starting with [auth][error].",
};

async function signInWithGoogle() {
  "use server";
  await signIn("google", { redirectTo: "/pipeline" });
}

async function devSignIn(formData: FormData) {
  "use server";
  try {
    await signIn(DEV_LOGIN_PROVIDER, { email: String(formData.get("email") ?? ""), redirectTo: "/pipeline" });
  } catch (err) {
    if (err instanceof AuthError) redirect(`/login?error=${err.type}`);
    throw err;
  }
}

export default async function LoginPage({ searchParams }: PageProps<"/login">) {
  if (await getCurrentUser()) redirect("/pipeline");
  const { error } = await searchParams;
  const errorKey = typeof error === "string" ? error : undefined;
  const devLogin = getEnv().devLogin;
  const members = devLogin
    ? await prisma.user.findMany({ where: { active: true }, orderBy: [{ role: "asc" }, { name: "asc" }] })
    : [];

  return (
    <main className="flex min-h-screen items-center justify-center bg-muted/40 p-6">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <CardTitle className="text-lg">Midway Outreach</CardTitle>
          <CardDescription>Sign in with your club Google account.</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          {errorKey ? (
            <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
              {ERRORS[errorKey] ?? "Sign-in failed. Try again."}
            </p>
          ) : null}
          <form action={signInWithGoogle}>
            <Button type="submit" className="w-full">
              Continue with Google
            </Button>
          </form>
          {devLogin ? (
            <div className="flex flex-col gap-2 border-t pt-4">
              <p className="text-xs text-muted-foreground">
                Local development only (AUTH_DEV_LOGIN). Sign in as a seeded member:
              </p>
              {members.map((m) => (
                <form key={m.id} action={devSignIn}>
                  <input type="hidden" name="email" value={m.email} />
                  <Button type="submit" variant="outline" className="w-full justify-between">
                    <span>{m.name}</span>
                    <span className="text-xs text-muted-foreground">{m.role === "ADMIN" ? "Admin" : "Sender"}</span>
                  </Button>
                </form>
              ))}
              {members.length === 0 ? (
                <p className="text-xs text-muted-foreground">No members yet. Run the seed script first.</p>
              ) : null}
            </div>
          ) : null}
        </CardContent>
      </Card>
    </main>
  );
}
