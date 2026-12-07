/**
 * Makes sure somebody can sign in to a fresh deployment.
 *
 *   npm run admin:ensure
 *
 * If no active admin exists and SEED_ADMIN_EMAIL is set, that Google account is
 * added (or restored) as an admin. Once any active admin exists this does
 * nothing, so it is safe to run on every start and it never overrides a
 * decision an admin made in the app.
 */
import "dotenv/config";
import { prisma } from "@/server/db";
import { log } from "@/server/log";

async function main(): Promise<void> {
  const email = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const admins = await prisma.user.count({ where: { role: "ADMIN", active: true } });
  if (admins > 0) return;
  if (!email || !email.includes("@")) {
    log.warn("admin.ensure", { note: "No active admin exists and SEED_ADMIN_EMAIL is not set, so nobody can sign in. Set it to your Google account's email and redeploy." });
    return;
  }
  const user = await prisma.user.upsert({
    where: { email },
    create: { email, name: email.split("@")[0] ?? "Admin", role: "ADMIN" },
    update: { role: "ADMIN", active: true },
  });
  await prisma.auditEvent.create({ data: { actorType: "SYSTEM", action: "MEMBER_CHANGED", entityType: "User", entityId: user.id, payload: { firstAdmin: true } } });
  log.info("admin.ensure", { created: true });
}

main()
  .catch((err) => {
    log.error("admin.ensure", { error: err instanceof Error ? err.message : String(err) });
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
