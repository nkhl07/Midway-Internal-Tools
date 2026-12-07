/**
 * The sign-in allowlist is the User table: a Google account may sign in only if
 * an active User row has its (lowercased) email. Admins manage that table.
 */
import type { Db } from "@/server/db";
import type { Role } from "@/generated/prisma/client";

export type SessionUser = {
  id: string;
  name: string;
  email: string;
  role: Role;
  apolloUserId: string | null;
};

export async function findAllowedUser(db: Db, email: string | null | undefined): Promise<SessionUser | null> {
  if (!email) return null;
  const user = await db.user.findUnique({ where: { email: email.trim().toLowerCase() } });
  if (!user || !user.active) return null;
  return { id: user.id, name: user.name, email: user.email, role: user.role, apolloUserId: user.apolloUserId };
}

/**
 * Decision for a Google sign-in. `emailVerified` is Google's own claim; an
 * unverified Google address is rejected even if it is on the allowlist.
 */
export async function isSignInAllowed(
  db: Db,
  input: { email: string | null | undefined; emailVerified: boolean | null | undefined },
): Promise<boolean> {
  if (input.emailVerified !== true) return false;
  return (await findAllowedUser(db, input.email)) !== null;
}
