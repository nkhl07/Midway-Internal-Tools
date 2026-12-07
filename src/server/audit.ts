import type { Db } from "@/server/db";
import { Prisma } from "@/server/db";

/** Who did something: a signed-in member, or the system (sync, jobs). */
export type Actor = { type: "USER"; userId: string } | { type: "SYSTEM" };

export const SYSTEM: Actor = { type: "SYSTEM" };
export const userActor = (userId: string): Actor => ({ type: "USER", userId });

export type AuditAction =
  | "PROSPECT_CLAIMED"
  | "CLAIM_RELEASED"
  | "ENROLLMENT_CREATED"
  | "ENROLLMENT_ACTIVATED"
  | "ENROLLMENT_FAILED"
  | "ENROLLMENT_STOPPED"
  | "ENROLLMENT_IMPORTED"
  | "ENROLLMENT_RELEASED"
  | "STAGE_CHANGED"
  | "SUPPRESSION_ADDED"
  | "SUPPRESSION_REMOVED"
  | "SETTING_CHANGED"
  | "COMPANY_OWNER_SET"
  | "COMPANY_DNC_CHANGED"
  | "CONFLICT_CREATED"
  | "CONFLICT_RESOLVED"
  | "MEMBER_CHANGED"
  | "MAILBOX_CHANGED"
  | "PROSPECT_DUPLICATE"
  | "NOTE_UPDATED"
  | "SEARCH_RUN_STARTED"
  | "SEARCH_RUN_FINISHED"
  | "SEARCH_RUN_CANCELLED"
  | "PRESET_CHANGED"
  | "ENRICHMENT_REQUESTED";

export type AuditInput = {
  actor: Actor;
  action: AuditAction;
  entityType: "Prospect" | "Enrollment" | "Company" | "Suppression" | "AppSetting" | "Conflict" | "User" | "Mailbox" | "SearchRun" | "SearchPreset" | "Sequence";
  entityId: string;
  payload?: Prisma.InputJsonValue;
};

/** Append one audit row. Call inside the same transaction as the change it records. */
export async function audit(db: Db, e: AuditInput): Promise<void> {
  await db.auditEvent.create({
    data: {
      actorType: e.actor.type,
      actorUserId: e.actor.type === "USER" ? e.actor.userId : null,
      action: e.action,
      entityType: e.entityType,
      entityId: e.entityId,
      payload: e.payload,
    },
  });
}
