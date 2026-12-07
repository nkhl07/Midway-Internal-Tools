import type { PrismaClient } from "@/generated/prisma/client";
import { canMoveManually, suppressesOnEntry } from "@/lib/stage-rules";
import { STAGE_LABEL, type Stage } from "@/lib/stages";
import { audit, userActor } from "@/server/audit";
import { addSuppression } from "@/server/dedup/suppression";
import { setStage } from "@/server/stage";

export type ManualStageResult =
  | { ok: true; message: string; /** The sequence is still running in Apollo and should be stopped. */ stopSequence: boolean }
  | { ok: false; message: string };

/**
 * A member moves a prospect to one of the manual stages. Only the prospect's
 * owner or an admin may; the move is recorded in the stage history and audit log.
 */
export async function changeStageManually(
  prisma: PrismaClient,
  input: { prospectId: string; to: Stage; userId: string; isAdmin: boolean; reason?: string },
): Promise<ManualStageResult> {
  return prisma.$transaction(async (tx) => {
    const p = await tx.prospect.findUnique({
      where: { id: input.prospectId },
      select: { stage: true, ownerUserId: true, email: true, enrollment: { select: { status: true, senderUserId: true } } },
    });
    if (!p) return { ok: false as const, message: "This prospect no longer exists." };
    const mine = p.ownerUserId === input.userId || p.enrollment?.senderUserId === input.userId;
    if (!mine && !input.isAdmin) return { ok: false as const, message: "Only the prospect's owner or an admin can change its stage." };
    if (p.stage === input.to) return { ok: false as const, message: `Already in ${STAGE_LABEL[input.to]}.` };
    if (!canMoveManually(p.stage, input.to)) {
      return { ok: false as const, message: `A prospect in "${STAGE_LABEL[p.stage]}" can't be moved to "${STAGE_LABEL[input.to]}" by hand.` };
    }

    const actor = userActor(input.userId);
    await setStage(tx, input.prospectId, input.to, actor, input.reason?.trim() || "set by hand");
    let suppressed = false;
    if (suppressesOnEntry(input.to) && p.email) {
      await addSuppression(tx, {
        value: p.email,
        type: "EMAIL",
        reason: input.to === "NOT_INTERESTED" ? "NOT_INTERESTED" : "MANUAL",
        actor,
        note: input.to === "NOT_INTERESTED" ? "Marked not interested" : "Marked do not contact",
      });
      suppressed = true;
    }
    // Once a person is being handled by hand, automated follow-ups should stop.
    const stopSequence = p.enrollment?.status === "ACTIVE" || p.enrollment?.status === "PAUSED";
    const parts = [`Moved to ${STAGE_LABEL[input.to]}.`];
    if (suppressed) parts.push("Their email is now on the suppression list.");
    if (stopSequence) parts.push("Stopping their sequence.");
    return { ok: true as const, message: parts.join(" "), stopSequence };
  });
}

export async function saveNote(prisma: PrismaClient, input: { prospectId: string; notes: string; userId: string }): Promise<void> {
  const notes = input.notes.trim().slice(0, 5000) || null;
  await prisma.$transaction(async (tx) => {
    await tx.prospect.update({ where: { id: input.prospectId }, data: { notes } });
    await audit(tx, { actor: userActor(input.userId), action: "NOTE_UPDATED", entityType: "Prospect", entityId: input.prospectId, payload: { length: notes?.length ?? 0 } });
  });
}
