"use server";

import { revalidatePath } from "next/cache";
import type { ActionResult } from "@/lib/action-result";
import { runAction } from "@/server/actions";
import { prisma } from "@/server/db";
import { enqueue } from "@/server/jobs/queue";
import { markSyncRequested } from "@/server/sync/cursor";

/** "Sync now": any member may ask. Pressing it repeatedly still results in one extra run. */
export async function syncNowAction(): Promise<ActionResult> {
  return runAction("sync.now", {}, async (user) => {
    await markSyncRequested(prisma, new Date());
    await enqueue("sync.all", { requestedByUserId: user.id });
    revalidatePath("/", "layout");
    return { ok: true, message: "Syncing with Apollo…" };
  });
}
