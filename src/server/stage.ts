import type { ProspectStage } from "@/generated/prisma/client";
import { audit, type Actor } from "@/server/audit";
import type { Db } from "@/server/db";

/**
 * The only place Prospect.stage is written. Every change appends a
 * ProspectStageEvent (for time-in-stage reporting) and an AuditEvent.
 * Returns false when the prospect is already in that stage.
 */
export async function setStage(
  tx: Db,
  prospectId: string,
  to: ProspectStage,
  actor: Actor,
  reason?: string,
): Promise<boolean> {
  // Lock the row so two writers can't both record a transition from the same stage.
  const rows = await tx.$queryRaw<{ stage: ProspectStage }[]>`
    SELECT "stage" FROM "Prospect" WHERE "id" = ${prospectId} FOR UPDATE`;
  const current = rows[0]?.stage;
  if (!current || current === to) return false;
  await tx.prospect.update({ where: { id: prospectId }, data: { stage: to, stageChangedAt: new Date() } });
  await tx.prospectStageEvent.create({
    data: {
      prospectId,
      fromStage: current,
      toStage: to,
      actorType: actor.type,
      actorUserId: actor.type === "USER" ? actor.userId : null,
      reason,
    },
  });
  await audit(tx, {
    actor,
    action: "STAGE_CHANGED",
    entityType: "Prospect",
    entityId: prospectId,
    payload: { from: current, to, ...(reason ? { reason } : {}) },
  });
  return true;
}
