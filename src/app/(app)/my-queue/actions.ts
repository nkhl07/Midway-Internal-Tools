"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionResult } from "@/lib/action-result";
import { plural } from "@/lib/format";
import { runAction } from "@/server/actions";
import { prisma } from "@/server/db";
import { claimNext, releaseClaim } from "@/server/dedup/claim";
import { releaseFailedEnrollment } from "@/server/dedup/enroll";
import { apolloRunMode } from "@/server/env";
import { enqueue } from "@/server/jobs/queue";

const ClaimSchema = z.object({
  sequenceId: z.string().min(1),
  mailboxId: z.string().min(1),
  count: z.coerce.number().int().min(1).max(200),
  sizeBucket: z.enum(["ANY", "SMALL", "LARGE"]),
});

/** Reserve the next N ready prospects for one sequence and one of the caller's mailboxes. */
export async function claimAction(_prev: ActionResult | null, form: FormData): Promise<ActionResult> {
  return runAction("queue.claim", {}, async (user) => {
    const parsed = ClaimSchema.safeParse({
      sequenceId: form.get("sequenceId"),
      mailboxId: form.get("mailboxId"),
      count: form.get("count"),
      sizeBucket: form.get("sizeBucket") ?? "ANY",
    });
    if (!parsed.success) return { ok: false, message: "Pick a sequence, a mailbox and a number between 1 and 200." };
    const { sequenceId, mailboxId, count, sizeBucket } = parsed.data;
    // The gate re-checks that the mailbox belongs to the caller; this is the friendly version.
    const mailbox = await prisma.mailbox.findFirst({ where: { id: mailboxId, userId: user.id, active: true } });
    if (!mailbox) return { ok: false, message: "That mailbox is not mapped to you. Ask an admin to map your Apollo mailbox." };

    const result = await claimNext(prisma, {
      senderUserId: user.id,
      mailboxId,
      sequenceId,
      count,
      sizeBucket: sizeBucket === "ANY" ? undefined : sizeBucket,
    });
    revalidatePath("/my-queue");
    const got = result.claimed.length;
    if (got === count) return { ok: true, message: `Claimed ${plural(got, "prospect")}.` };
    // Fewer than asked: say why. A cap or sequence problem stops the claim; otherwise the pool ran out.
    const blocker = result.rejected.find((r) => ["MAILBOX_CAP", "MAILBOX_INVALID", "SEQUENCE_INACTIVE", "SENDER_INACTIVE"].includes(r.code));
    const why = blocker ? blocker.message : "No more ready prospects match (others are claimed, or their company is at its limit or owned by another sender).";
    if (got === 0) return { ok: false, message: `Nothing claimed. ${why}` };
    return { ok: true, message: `Claimed ${got} of ${count}. ${why}` };
  });
}

const Ids = z.array(z.string().min(1)).min(1).max(200);

export async function releaseClaimsAction(prospectIds: string[]): Promise<ActionResult> {
  return runAction("queue.release", {}, async (user) => {
    const ids = Ids.safeParse(prospectIds);
    if (!ids.success) return { ok: false, message: "Select at least one prospect." };
    let released = 0;
    let firstError: string | null = null;
    for (const prospectId of ids.data) {
      const r = await releaseClaim(prisma, { prospectId, actorUserId: user.id, actorIsAdmin: user.role === "ADMIN" });
      if (r.ok) released += 1;
      else firstError ??= r.message;
    }
    revalidatePath("/my-queue");
    if (released === 0) return { ok: false, message: firstError ?? "Nothing was released." };
    return { ok: true, message: `Released ${plural(released, "prospect")} back to the pool.` };
  });
}

/**
 * Queue an enroll job for the caller's claimed prospects. The worker runs the
 * pre-enroll gate again for each one and is the only process that talks to Apollo.
 */
export async function enrollAction(prospectIds: string[]): Promise<ActionResult> {
  return runAction("queue.enroll", {}, async (user) => {
    const ids = Ids.safeParse(prospectIds);
    if (!ids.success) return { ok: false, message: "Select at least one prospect." };
    const mine = await prisma.prospect.findMany({
      where: { id: { in: ids.data }, ownerUserId: user.id, stage: "CLAIMED", enrollment: { is: null } },
      select: { id: true },
    });
    // A double click must not queue the same prospects twice (the job would refuse them anyway).
    const inFlight = await prisma.enrollBatch.findMany({ where: { senderUserId: user.id, status: { in: ["QUEUED", "RUNNING"] } }, select: { prospectIds: true } });
    const busy = new Set(inFlight.flatMap((b) => b.prospectIds));
    const toEnroll = mine.map((p) => p.id).filter((id) => !busy.has(id));
    if (toEnroll.length === 0) {
      return { ok: false, message: busy.size > 0 ? "Those prospects are already being enrolled." : "Those prospects are no longer claimed by you." };
    }
    const batch = await prisma.enrollBatch.create({ data: { senderUserId: user.id, prospectIds: toEnroll, dryRun: apolloRunMode() === "dry-run" } });
    await enqueue("enroll.batch", { batchId: batch.id, prospectIds: toEnroll, senderUserId: user.id });
    revalidatePath("/my-queue");
    return { ok: true, message: `Enrolling ${plural(toEnroll.length, "prospect")}. Results appear below.` };
  });
}

/** Ask the worker to stop a prospect's sequence in Apollo. Only the sender or an admin may. */
export async function stopSequenceAction(prospectId: string): Promise<ActionResult> {
  return runAction("queue.stop", {}, async (user) => {
    const e = await prisma.enrollment.findUnique({ where: { prospectId }, include: { prospect: { select: { ownerUserId: true } } } });
    if (!e) return { ok: false, message: "This prospect is not in a sequence." };
    const allowed = user.role === "ADMIN" || e.senderUserId === user.id || e.prospect.ownerUserId === user.id;
    if (!allowed) return { ok: false, message: "Only the sender or an admin can stop this sequence." };
    if (e.status !== "ACTIVE" && e.status !== "PAUSED") return { ok: false, message: "This sequence is not running." };
    await prisma.enrollment.update({ where: { id: e.id }, data: { stopRequestedAt: new Date(), stopError: null } });
    await enqueue("enroll.stop", { prospectId, userId: user.id });
    revalidatePath("/my-queue");
    revalidatePath(`/prospects/${prospectId}`);
    return { ok: true, message: "Stopping the sequence…" };
  });
}

/** Admin only: discard a failed enrollment so the prospect returns to the pool. */
export async function releaseFailedAction(enrollmentId: string): Promise<ActionResult> {
  return runAction("queue.releaseFailed", { admin: true }, async (user) => {
    const r = await releaseFailedEnrollment(prisma, { enrollmentId, adminUserId: user.id });
    revalidatePath("/my-queue");
    revalidatePath("/admin");
    return r.ok ? { ok: true, message: "Released. The prospect is ready to claim again." } : r;
  });
}
