import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { prisma } from "@/server/db";
import { findAllowedUser, type SessionUser } from "./allowlist";

/**
 * The signed-in member, re-validated against the database on every request.
 * Returns null when there is no session or the member was removed or deactivated.
 */
export const getCurrentUser = cache(async (): Promise<SessionUser | null> => {
  const session = await auth();
  return findAllowedUser(prisma, session?.user?.email);
});

/** For pages and server actions any member may use. */
export async function requireUser(): Promise<SessionUser> {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  return user;
}

/** For admin pages and actions. Senders are sent back to the pipeline. */
export async function requireAdmin(): Promise<SessionUser> {
  const user = await requireUser();
  if (user.role !== "ADMIN") redirect("/pipeline?denied=admin");
  return user;
}

export class ForbiddenError extends Error {
  constructor(message = "You don't have permission to do that.") {
    super(message);
    this.name = "ForbiddenError";
  }
}
