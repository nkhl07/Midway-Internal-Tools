/**
 * Apollo users and mailboxes. A member is matched to their Apollo user by email
 * address; each mailbox whose Apollo user is a member is added for that member.
 * Mappings an admin has set by hand are never overwritten.
 */
import type { PrismaClient } from "@/generated/prisma/client";
import type { ApolloClient } from "@/server/apollo/client";
import { audit, SYSTEM } from "@/server/audit";
import type { Prisma } from "@/server/db";

export const DIRECTORY_SETTING = "apolloDirectory";

export type ApolloDirectory = {
  capturedAt: string;
  users: { id: string; email: string | null; name: string | null }[];
  emailAccounts: { id: string; userId: string | null; email: string | null; active: boolean; dailyLimit: number | null }[];
};

export type DirectoryStats = { apolloUsers: number; apolloMailboxes: number; membersMatched: number; mailboxesAdded: number; mailboxesDeactivated: number };

export async function syncDirectory({ prisma, apollo }: { prisma: PrismaClient; apollo: ApolloClient }, now: Date = new Date()): Promise<DirectoryStats> {
  const stats: DirectoryStats = { apolloUsers: 0, apolloMailboxes: 0, membersMatched: 0, mailboxesAdded: 0, mailboxesDeactivated: 0 };
  const users: ApolloDirectory["users"] = [];
  for (let page = 1; page <= 20; page++) {
    const res = await apollo.listUsers({ page, per_page: 100 });
    const rows = (res.users ?? []).filter((u) => u.deleted !== true);
    for (const u of rows) users.push({ id: u.id, email: u.email?.trim().toLowerCase() ?? null, name: u.name ?? ([u.first_name, u.last_name].filter(Boolean).join(" ") || null) });
    const totalPages = res.pagination?.total_pages;
    if ((res.users ?? []).length === 0 || (typeof totalPages === "number" ? page >= totalPages : true)) break;
  }
  stats.apolloUsers = users.length;

  for (const u of users) {
    if (!u.email) continue;
    const member = await prisma.user.findUnique({ where: { email: u.email } });
    if (!member || member.apolloUserId) continue;
    const taken = await prisma.user.findUnique({ where: { apolloUserId: u.id }, select: { id: true } });
    if (taken) continue;
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: member.id }, data: { apolloUserId: u.id } });
      await audit(tx, { actor: SYSTEM, action: "MEMBER_CHANGED", entityType: "User", entityId: member.id, payload: { apolloUserId: u.id, via: "matched to Apollo user by email" } });
    });
    stats.membersMatched += 1;
  }

  const accounts = (await apollo.listEmailAccounts()).email_accounts ?? [];
  stats.apolloMailboxes = accounts.length;
  const emailAccounts: ApolloDirectory["emailAccounts"] = [];
  for (const a of accounts) {
    const usable = a.active !== false && !a.revoked_at;
    emailAccounts.push({ id: a.id, userId: a.user_id ?? null, email: a.email ?? null, active: usable, dailyLimit: a.email_daily_threshold ?? null });
    const existing = await prisma.mailbox.findUnique({ where: { apolloEmailAccountId: a.id } });
    if (existing) {
      // Keep the member mapping and the cap an admin chose. A mailbox Apollo has disconnected is switched off.
      const deactivate = existing.active && !usable;
      await prisma.mailbox.update({
        where: { id: existing.id },
        data: { emailAddress: a.email ?? existing.emailAddress, apolloDailySendLimit: a.email_daily_threshold ?? existing.apolloDailySendLimit, ...(deactivate ? { active: false } : {}) },
      });
      if (deactivate) {
        stats.mailboxesDeactivated += 1;
        await audit(prisma, { actor: SYSTEM, action: "MAILBOX_CHANGED", entityType: "Mailbox", entityId: existing.id, payload: { active: false, via: "inactive or revoked in Apollo", reason: a.inactive_reason ?? null } });
      }
      continue;
    }
    if (!a.user_id || !a.email || !usable) continue;
    const owner = await prisma.user.findUnique({ where: { apolloUserId: a.user_id } });
    if (!owner) continue; // the admin can map it by hand from the Admin page
    const created = await prisma.mailbox.create({ data: { userId: owner.id, apolloEmailAccountId: a.id, emailAddress: a.email, apolloDailySendLimit: a.email_daily_threshold ?? null } });
    await audit(prisma, { actor: SYSTEM, action: "MAILBOX_CHANGED", entityType: "Mailbox", entityId: created.id, payload: { userId: owner.id, email: a.email, via: "found in Apollo" } });
    stats.mailboxesAdded += 1;
  }

  const snapshot: ApolloDirectory = { capturedAt: now.toISOString(), users, emailAccounts };
  await prisma.appSetting.upsert({
    where: { key: DIRECTORY_SETTING },
    create: { key: DIRECTORY_SETTING, value: snapshot as unknown as Prisma.InputJsonValue },
    update: { value: snapshot as unknown as Prisma.InputJsonValue },
  });
  return stats;
}

export async function getDirectorySnapshot(prisma: PrismaClient): Promise<ApolloDirectory | null> {
  const row = await prisma.appSetting.findUnique({ where: { key: DIRECTORY_SETTING } });
  return (row?.value as ApolloDirectory | undefined) ?? null;
}
