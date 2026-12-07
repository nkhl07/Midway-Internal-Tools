"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionResult } from "@/lib/action-result";
import { MANUAL_TARGETS } from "@/lib/stage-rules";
import type { Stage } from "@/lib/stages";
import { runAction } from "@/server/actions";
import { prisma } from "@/server/db";
import { enqueue } from "@/server/jobs/queue";
import { changeStageManually, saveNote } from "@/server/pipeline/manual-stage";

const MoveSchema = z.object({
  prospectId: z.string().min(1).max(64),
  to: z.string().refine((s): s is Stage => (MANUAL_TARGETS as readonly string[]).includes(s)),
  reason: z.string().max(300).optional(),
});

/** Move a prospect to one of the manual stages (board drag, card menu or the prospect page). */
export async function moveStageAction(prospectId: string, to: string, reason?: string): Promise<ActionResult> {
  return runAction("pipeline.moveStage", {}, async (user) => {
    const parsed = MoveSchema.safeParse({ prospectId, to, reason });
    if (!parsed.success) return { ok: false, message: "That stage can't be set by hand." };
    const result = await changeStageManually(prisma, {
      prospectId: parsed.data.prospectId,
      to: parsed.data.to as Stage,
      userId: user.id,
      isAdmin: user.role === "ADMIN",
      reason: parsed.data.reason,
    });
    if (result.ok && result.stopSequence) {
      // The person is now handled by hand: tell the worker to end their sequence in Apollo.
      await prisma.enrollment.updateMany({ where: { prospectId: parsed.data.prospectId, status: { in: ["ACTIVE", "PAUSED"] } }, data: { stopRequestedAt: new Date(), stopError: null } });
      await enqueue("enroll.stop", { prospectId: parsed.data.prospectId, userId: user.id });
    }
    revalidatePath("/pipeline");
    revalidatePath(`/prospects/${parsed.data.prospectId}`);
    return result.ok ? { ok: true, message: result.message } : result;
  });
}

const NoteSchema = z.object({ prospectId: z.string().min(1).max(64), notes: z.string().max(5000) });

export async function saveNoteAction(prospectId: string, notes: string): Promise<ActionResult> {
  return runAction("pipeline.saveNote", {}, async (user) => {
    const parsed = NoteSchema.safeParse({ prospectId, notes });
    if (!parsed.success) return { ok: false, message: "Notes can be up to 5,000 characters." };
    const exists = await prisma.prospect.findUnique({ where: { id: parsed.data.prospectId }, select: { id: true } });
    if (!exists) return { ok: false, message: "This prospect no longer exists." };
    await saveNote(prisma, { prospectId: parsed.data.prospectId, notes: parsed.data.notes, userId: user.id });
    revalidatePath(`/prospects/${parsed.data.prospectId}`);
    return { ok: true, message: "Notes saved." };
  });
}
