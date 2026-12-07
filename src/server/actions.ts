import "server-only";
import type { ActionResult } from "@/lib/action-result";
import { getCurrentUser } from "@/server/auth/session";
import type { SessionUser } from "@/server/auth/allowlist";
import { log } from "@/server/log";

/**
 * Wraps a server action: checks the caller is a signed-in member (or an admin),
 * and turns any thrown error into a message instead of a crashed page.
 * Server actions are reachable by direct POST, so the check lives here, not in the UI.
 */
export async function runAction(
  name: string,
  opts: { admin?: boolean },
  fn: (user: SessionUser) => Promise<ActionResult>,
): Promise<ActionResult> {
  const user = await getCurrentUser();
  if (!user) return { ok: false, message: "Your session has ended. Sign in again." };
  if (opts.admin && user.role !== "ADMIN") return { ok: false, message: "Only an admin can do that." };
  try {
    return await fn(user);
  } catch (err) {
    log.error("action.failed", { action: name, userId: user.id, error: err instanceof Error ? err.message : String(err) });
    return { ok: false, message: "Something went wrong. Nothing was changed; try again." };
  }
}
