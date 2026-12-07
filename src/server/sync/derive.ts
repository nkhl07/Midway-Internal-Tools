/**
 * Turns what the sync learned about a prospect (emails, replies, bounces, the
 * state of the enrollment) into the automatic part of the pipeline:
 *   - stage moves up to REPLIED, and to the exit stages BOUNCED, UNSUBSCRIBED,
 *     NOT_INTERESTED and FINISHED_NO_REPLY
 *   - bounces, unsubscribes and "not interested" replies go on the suppression list
 * Stages a person sets by hand (Interested and later) are never overwritten.
 */
import type { PrismaClient, ProspectStage } from "@/generated/prisma/client";
import { SYSTEM } from "@/server/audit";
import { addSuppression } from "@/server/dedup/suppression";
import { setStage } from "@/server/stage";

export type ProspectFacts = {
  bounced: boolean;
  unsubscribed: boolean;
  notInterested: boolean;
  /** A real reply (out-of-office auto-replies do not count). */
  replied: boolean;
  opened: boolean;
  /** A confirmed enrollment exists, or at least one email was sent. */
  inSequence: boolean;
  /** The enrollment is finished or stopped. */
  ended: boolean;
};

const BEFORE_SEQUENCE: ProspectStage[] = ["SOURCED", "READY", "CLAIMED", "UNREACHABLE"];
const RUNNING: ProspectStage[] = ["IN_SEQUENCE", "OPENED"];

/** The stage the sync should move this prospect to, or null to leave it alone. */
export function autoStage(current: ProspectStage, f: ProspectFacts): ProspectStage | null {
  let stage = current;
  // An enrollment or an email exists, so the prospect is at least "in sequence".
  if (BEFORE_SEQUENCE.includes(stage) && f.inSequence) stage = "IN_SEQUENCE";
  const automatic = [...RUNNING, "REPLIED", "FINISHED_NO_REPLY"].includes(stage);
  if (!automatic) return stage === current ? null : stage;

  let target: ProspectStage = stage;
  if (f.unsubscribed) target = "UNSUBSCRIBED";
  else if (f.bounced && stage !== "REPLIED") target = "BOUNCED";
  else if (f.notInterested) target = "NOT_INTERESTED";
  else if (f.replied) target = "REPLIED";
  else if (stage === "REPLIED") target = "REPLIED";
  else if (f.ended) target = "FINISHED_NO_REPLY";
  else if (f.opened && stage !== "FINISHED_NO_REPLY") target = "OPENED";
  return target === current ? null : target;
}

const REASON: Partial<Record<ProspectStage, string>> = {
  IN_SEQUENCE: "email activity found in Apollo",
  OPENED: "opened an email",
  REPLIED: "replied",
  BOUNCED: "email bounced",
  UNSUBSCRIBED: "unsubscribed",
  NOT_INTERESTED: "replied: not interested",
  FINISHED_NO_REPLY: "sequence ended without a reply",
};

export type DeriveResult = { stageChanged: boolean; suppressed: boolean };

export async function deriveProspect(
  prisma: PrismaClient,
  prospectId: string,
  extra: { unsubscribed?: boolean } = {},
): Promise<DeriveResult> {
  return prisma.$transaction(async (tx) => {
    const prospect = await tx.prospect.findUnique({
      where: { id: prospectId },
      select: { stage: true, email: true, enrollment: { select: { status: true } } },
    });
    if (!prospect) return { stageChanged: false, suppressed: false };
    const messages = await tx.emailMessage.findMany({
      where: { prospectId },
      select: { status: true, replyClass: true, repliedAt: true, openedAt: true, bouncedAt: true, unsubscribedAt: true, numOpens: true },
    });
    const e = prospect.enrollment;
    const live = e !== null && e.status !== "PENDING" && e.status !== "FAILED";
    const sent = messages.some((m) => m.status === "SENT" || m.status === "BOUNCED" || m.status === "SPAM_BLOCKED");
    const facts: ProspectFacts = {
      bounced: messages.some((m) => m.status === "BOUNCED" || m.status === "SPAM_BLOCKED" || m.bouncedAt !== null),
      unsubscribed: extra.unsubscribed === true || messages.some((m) => m.unsubscribedAt !== null || m.replyClass === "unsubscribe"),
      notInterested: messages.some((m) => m.replyClass === "not_interested"),
      replied: messages.some((m) => m.repliedAt !== null && m.replyClass !== "out_of_office"),
      opened: messages.some((m) => m.openedAt !== null || m.numOpens > 0),
      inSequence: live || sent,
      // Emails with no enrollment behind them (the contact was removed from the sequence in Apollo) count as ended.
      ended: e ? e.status === "FINISHED" || e.status === "STOPPED" : sent,
    };

    // Suppression does not depend on the stage: a person who unsubscribes after a
    // meeting was booked is still never emailed again.
    let suppressed = false;
    if (prospect.email) {
      const reason = facts.unsubscribed ? "UNSUBSCRIBED" : facts.bounced ? "BOUNCED" : facts.notInterested ? "NOT_INTERESTED" : null;
      if (reason) {
        const exists = await tx.suppression.findUnique({ where: { value: prospect.email.trim().toLowerCase() }, select: { id: true } });
        if (!exists) {
          await addSuppression(tx, { value: prospect.email, type: "EMAIL", reason, actor: SYSTEM, note: "Added by sync" });
          suppressed = true;
        }
      }
    }

    const target = autoStage(prospect.stage, facts);
    const stageChanged = target ? await setStage(tx, prospectId, target, SYSTEM, REASON[target]) : false;
    return { stageChanged, suppressed };
  }, { maxWait: 15_000, timeout: 60_000 });
}
