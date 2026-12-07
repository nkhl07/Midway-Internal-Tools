/**
 * Members (the sign-in allowlist) and the mapping of Apollo mailboxes to members.
 * Every change is audited. An admin can never lock the club out: the last active
 * admin can't be demoted or deactivated.
 */
import type { PrismaClient, Role } from "@/generated/prisma/client";
import { audit, userActor } from "@/server/audit";
import { isUniqueViolation } from "@/server/db";
import { looksLikeEmail, normalizeEmail } from "@/server/dedup/normalize";
import { getDirectorySnapshot } from "@/server/sync/directory";

export type AdminResult = { ok: true; message: string } | { ok: false; message: string };
const fail = (message: string): AdminResult => ({ ok: false, message });

export async function addMember(prisma: PrismaClient, input: { name: string; email: string; role: Role; adminUserId: string }): Promise<AdminResult> {
  const name = input.name.trim();
  const email = normalizeEmail(input.email);
  if (!name) return fail("Enter the member's name.");
  if (!looksLikeEmail(email)) return fail("Enter the Google account email the member signs in with.");
  try {
    await prisma.$transaction(async (tx) => {
      // If Apollo already lists a user with this email, link them straight away.
      const directory = await tx.appSetting.findUnique({ where: { key: "apolloDirectory" } });
      const apolloUsers = ((directory?.value as { users?: { id: string; email: string | null }[] } | null)?.users ?? []).filter((u) => u.email === email);
      const apolloUserId = apolloUsers[0]?.id ?? null;
      const taken = apolloUserId ? await tx.user.findUnique({ where: { apolloUserId }, select: { id: true } }) : null;
      const user = await tx.user.create({ data: { name, email, role: input.role, apolloUserId: taken ? null : apolloUserId } });
      await audit(tx, { actor: userActor(input.adminUserId), action: "MEMBER_CHANGED", entityType: "User", entityId: user.id, payload: { added: true, email, role: input.role } });
    });
  } catch (err) {
    if (isUniqueViolation(err)) return fail("Someone with that email is already a member.");
    throw err;
  }
  return { ok: true, message: `${name} can now sign in with ${email}.` };
}

export async function updateMember(
  prisma: PrismaClient,
  input: { userId: string; adminUserId: string; name?: string; role?: Role; active?: boolean; apolloUserId?: string | null },
): Promise<AdminResult> {
  try {
    return await prisma.$transaction(async (tx) => {
      // Serialise admin changes, so two admins can't demote each other at the same moment.
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "role" = 'ADMIN' ORDER BY "id" FOR UPDATE`;
      const user = await tx.user.findUnique({ where: { id: input.userId } });
      if (!user) return fail("That member no longer exists.");

      const role = input.role ?? user.role;
      const active = input.active ?? user.active;
      const losesAdmin = user.role === "ADMIN" && user.active && (role !== "ADMIN" || !active);
      if (losesAdmin) {
        if (user.id === input.adminUserId) return fail("You can't remove your own admin access. Ask another admin.");
        const otherAdmins = await tx.user.count({ where: { role: "ADMIN", active: true, id: { not: user.id } } });
        if (otherAdmins === 0) return fail("This is the only active admin. Make someone else an admin first.");
      }
      const name = input.name === undefined ? user.name : input.name.trim();
      if (!name) return fail("A member needs a name.");
      const apolloUserId = input.apolloUserId === undefined ? user.apolloUserId : input.apolloUserId || null;

      const changes: Record<string, { from: unknown; to: unknown }> = {};
      if (name !== user.name) changes.name = { from: user.name, to: name };
      if (role !== user.role) changes.role = { from: user.role, to: role };
      if (active !== user.active) changes.active = { from: user.active, to: active };
      if (apolloUserId !== user.apolloUserId) changes.apolloUserId = { from: user.apolloUserId, to: apolloUserId };
      if (Object.keys(changes).length === 0) return { ok: true as const, message: "Nothing to change." };

      await tx.user.update({ where: { id: user.id }, data: { name, role, active, apolloUserId } });
      await audit(tx, { actor: userActor(input.adminUserId), action: "MEMBER_CHANGED", entityType: "User", entityId: user.id, payload: JSON.parse(JSON.stringify(changes)) });
      const what = changes.active ? (active ? `${name} can sign in again.` : `${name} can no longer sign in.`) : `${name} updated.`;
      return { ok: true as const, message: what };
    });
  } catch (err) {
    if (isUniqueViolation(err, "apolloUserId")) return fail("That Apollo user is already linked to another member.");
    throw err;
  }
}

/**
 * Give an Apollo mailbox to a member. The mailbox must be one Apollo reported
 * (the directory snapshot); its address is taken from there, never typed in.
 */
export async function mapMailbox(prisma: PrismaClient, input: { apolloEmailAccountId: string; userId: string; adminUserId: string }): Promise<AdminResult> {
  const directory = await getDirectorySnapshot(prisma);
  const account = directory?.emailAccounts.find((a) => a.id === input.apolloEmailAccountId);
  if (!account || !account.email) return fail("Apollo doesn't list that mailbox. Run a sync, then try again.");
  const member = await prisma.user.findUnique({ where: { id: input.userId } });
  if (!member || !member.active) return fail("Pick an active member.");

  await prisma.$transaction(async (tx) => {
    const existing = await tx.mailbox.findUnique({ where: { apolloEmailAccountId: account.id } });
    if (existing) {
      await tx.mailbox.update({ where: { id: existing.id }, data: { userId: member.id, active: account.active, emailAddress: account.email! } });
      await audit(tx, { actor: userActor(input.adminUserId), action: "MAILBOX_CHANGED", entityType: "Mailbox", entityId: existing.id, payload: { userId: { from: existing.userId, to: member.id }, email: account.email } });
    } else {
      const created = await tx.mailbox.create({ data: { userId: member.id, apolloEmailAccountId: account.id, emailAddress: account.email!, apolloDailySendLimit: account.dailyLimit, active: account.active } });
      await audit(tx, { actor: userActor(input.adminUserId), action: "MAILBOX_CHANGED", entityType: "Mailbox", entityId: created.id, payload: { userId: member.id, email: account.email, via: "mapped by admin" } });
    }
  });
  return { ok: true, message: `${account.email} now sends for ${member.name}.` };
}

export const CAP_MIN = 1;
export const CAP_MAX = 500;

export async function updateMailbox(prisma: PrismaClient, input: { mailboxId: string; adminUserId: string; dailyNewContactCap?: number; active?: boolean }): Promise<AdminResult> {
  const mailbox = await prisma.mailbox.findUnique({ where: { id: input.mailboxId } });
  if (!mailbox) return fail("That mailbox no longer exists.");
  const cap = input.dailyNewContactCap ?? mailbox.dailyNewContactCap;
  if (!Number.isInteger(cap) || cap < CAP_MIN || cap > CAP_MAX) return fail(`The daily cap must be a whole number from ${CAP_MIN} to ${CAP_MAX}.`);
  const active = input.active ?? mailbox.active;
  if (cap === mailbox.dailyNewContactCap && active === mailbox.active) return { ok: true, message: "Nothing to change." };
  await prisma.$transaction(async (tx) => {
    await tx.mailbox.update({ where: { id: mailbox.id }, data: { dailyNewContactCap: cap, active } });
    await audit(tx, {
      actor: userActor(input.adminUserId),
      action: "MAILBOX_CHANGED",
      entityType: "Mailbox",
      entityId: mailbox.id,
      payload: {
        ...(cap !== mailbox.dailyNewContactCap ? { dailyNewContactCap: { from: mailbox.dailyNewContactCap, to: cap } } : {}),
        ...(active !== mailbox.active ? { active: { from: mailbox.active, to: active } } : {}),
      },
    });
  });
  return { ok: true, message: active !== mailbox.active ? (active ? `${mailbox.emailAddress} switched on.` : `${mailbox.emailAddress} switched off. Nobody can enroll from it.`) : `${mailbox.emailAddress}: up to ${cap} new contacts a day.` };
}
