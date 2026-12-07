/**
 * The pre-enroll gate. Every path that can lead to an Apollo enrollment calls
 * this one function: claiming (mode "claim") and the enroll job (mode "enroll").
 *
 * It only reads. Callers must run it inside a transaction in which they already
 * hold row locks on the mailbox, the prospect and the prospect's company (see
 * claim.ts and enroll.ts), so the counts it reads cannot change underneath it.
 */
import type { Db } from "@/server/db";
import { bucketForEmployeeCount, type Rules } from "@/server/settings";
import { startOfDayInTimeZone } from "@/server/time";
import { findSuppression } from "./suppression";

export type GateCode =
  | "NOT_FOUND"
  | "ALREADY_CLAIMED"
  | "WRONG_STAGE"
  | "NOT_OWNER"
  | "DUPLICATE_PERSON"
  | "NO_EMAIL"
  | "EMAIL_NOT_VERIFIED"
  | "SUPPRESSED"
  | "ALREADY_ENROLLED"
  | "ALREADY_EMAILED"
  | "COMPANY_DO_NOT_CONTACT"
  | "COMPANY_OWNED_BY_OTHER"
  | "COMPANY_LIMIT"
  | "COMPANY_SIZE_OUT_OF_RANGE"
  | "SENIORITY_NOT_ALLOWED"
  | "SENDER_INACTIVE"
  | "MAILBOX_INVALID"
  | "MAILBOX_CAP"
  | "SEQUENCE_INACTIVE";

export type GateRejection = {
  ok: false;
  code: GateCode;
  /** Plain-language reason shown to the sender. */
  message: string;
  /**
   * True when trying again later cannot help (suppressed, already contacted).
   * False for conditions that can clear (daily cap reached, company at its limit).
   */
  permanent: boolean;
};
export type GateResult = { ok: true } | GateRejection;

export type GateInput = {
  prospectId: string;
  senderUserId: string;
  mailboxId: string;
  sequenceId: string;
  /** claim: prospect must be READY and unowned. enroll: must be CLAIMED by this sender. */
  mode: "claim" | "enroll";
  rules: Rules;
  capTimeZone: string;
  now?: Date;
};

const reject = (code: GateCode, message: string, permanent: boolean): GateRejection => ({ ok: false, code, message, permanent });

/** Enrollment states that count as "this person is being worked". */
const LIVE_ENROLLMENT = ["PENDING", "ACTIVE", "PAUSED"] as const;

export async function checkEnrollGate(tx: Db, input: GateInput): Promise<GateResult> {
  const now = input.now ?? new Date();
  const { rules } = input;

  const prospect = await tx.prospect.findUnique({
    where: { id: input.prospectId },
    include: { company: true, owner: { select: { name: true } }, enrollment: { select: { id: true, status: true } } },
  });
  if (!prospect) return reject("NOT_FOUND", "This prospect no longer exists.", true);

  // ── Who holds it ───────────────────────────────────────────────────────────
  if (input.mode === "claim") {
    if (prospect.ownerUserId && prospect.ownerUserId !== input.senderUserId) {
      return reject("ALREADY_CLAIMED", `Already claimed by ${prospect.owner?.name ?? "another member"}.`, false);
    }
    if (prospect.ownerUserId === input.senderUserId && prospect.stage === "CLAIMED") {
      return reject("ALREADY_CLAIMED", "You have already claimed this prospect.", false);
    }
    if (prospect.stage !== "READY") {
      return reject("WRONG_STAGE", `Only READY prospects can be claimed (this one is ${prospect.stage}).`, false);
    }
  } else {
    if (prospect.ownerUserId !== input.senderUserId) {
      return reject("NOT_OWNER", `Claimed by ${prospect.owner?.name ?? "nobody"}; only the owner can enroll.`, false);
    }
    if (prospect.stage !== "CLAIMED") {
      // An existing enrollment is the more useful thing to report.
      if (prospect.enrollment) return reject("ALREADY_ENROLLED", "This prospect has already been enrolled in a sequence.", true);
      return reject("WRONG_STAGE", `Only CLAIMED prospects can be enrolled (this one is ${prospect.stage}).`, false);
    }
  }

  // ── The person ─────────────────────────────────────────────────────────────
  if (prospect.duplicateOfId) {
    return reject("DUPLICATE_PERSON", "This is a duplicate record of a person we already track.", true);
  }
  if (!prospect.email || !prospect.emailNormalized) {
    return reject("NO_EMAIL", "No email address on file.", true);
  }
  if (rules.requireVerifiedEmail && prospect.emailStatus !== "verified") {
    return reject("EMAIL_NOT_VERIFIED", `Email is not verified (status: ${prospect.emailStatus ?? "unknown"}).`, true);
  }

  const suppression = await findSuppression(tx, prospect.emailNormalized, [prospect.company?.domain]);
  if (suppression) {
    const what = suppression.type === "DOMAIN" ? `the domain ${suppression.value}` : "this address";
    return reject("SUPPRESSED", `Suppressed: ${what} is on the do-not-contact list (${suppression.reason.toLowerCase().replace(/_/g, " ")}).`, true);
  }

  if (prospect.enrollment) {
    return reject("ALREADY_ENROLLED", "This prospect has already been enrolled in a sequence.", true);
  }

  const priorEmail = await tx.emailMessage.findFirst({
    where: { toEmailNormalized: prospect.emailNormalized },
    select: { id: true, sentAt: true },
  });
  if (priorEmail) {
    return reject("ALREADY_EMAILED", "An outreach email has already gone to this address.", true);
  }

  // ── The company ────────────────────────────────────────────────────────────
  const company = prospect.company;
  if (company) {
    if (company.doNotContact) {
      return reject("COMPANY_DO_NOT_CONTACT", `${company.name} is marked do-not-contact.`, true);
    }

    const sizeKnown = company.employeeCount !== null;
    const actualBucket = sizeKnown ? bucketForEmployeeCount(rules, company.employeeCount) : company.sizeBucket;
    if (!actualBucket) {
      return reject(
        "COMPANY_SIZE_OUT_OF_RANGE",
        `${company.name} has ${company.employeeCount} employees, outside both size buckets.`,
        true,
      );
    }
    const allowed: readonly string[] = rules.seniorities[actualBucket];
    if (!prospect.seniority || !allowed.includes(prospect.seniority)) {
      return reject(
        "SENIORITY_NOT_ALLOWED",
        `Seniority "${prospect.seniority ?? "unknown"}" is not contacted at ${actualBucket.toLowerCase()} companies.`,
        true,
      );
    }

    // Colleagues currently claimed or in a live enrollment.
    const colleagues = await tx.prospect.findMany({
      where: {
        companyId: company.id,
        id: { not: prospect.id },
        OR: [{ stage: "CLAIMED" }, { enrollment: { status: { in: [...LIVE_ENROLLMENT] } } }],
      },
      select: { ownerUserId: true, owner: { select: { name: true } }, enrollment: { select: { senderUserId: true } } },
    });

    if (rules.enforceCompanyOwnership) {
      if (company.ownerUserId && company.ownerUserId !== input.senderUserId) {
        const owner = await tx.user.findUnique({ where: { id: company.ownerUserId }, select: { name: true } });
        return reject("COMPANY_OWNED_BY_OTHER", `${company.name} belongs to ${owner?.name ?? "another member"}.`, false);
      }
      const other = colleagues.find((c) => (c.enrollment?.senderUserId ?? c.ownerUserId) !== input.senderUserId);
      if (other) {
        return reject(
          "COMPANY_OWNED_BY_OTHER",
          `${other.owner?.name ?? "Another member"} is already working ${company.name}.`,
          false,
        );
      }
    }
    if (colleagues.length >= rules.maxActiveProspectsPerCompany) {
      return reject(
        "COMPANY_LIMIT",
        `${company.name} already has ${colleagues.length} active prospect${colleagues.length === 1 ? "" : "s"} (limit ${rules.maxActiveProspectsPerCompany}).`,
        false,
      );
    }
  }

  // ── Sender, mailbox, sequence ──────────────────────────────────────────────
  // Sequential on purpose: one transaction is one connection, which runs one query at a time.
  const sender = await tx.user.findUnique({ where: { id: input.senderUserId }, select: { active: true } });
  const mailbox = await tx.mailbox.findUnique({ where: { id: input.mailboxId } });
  const sequence = await tx.sequence.findUnique({
    where: { id: input.sequenceId },
    select: { active: true, archived: true, name: true },
  });
  if (!sender?.active) return reject("SENDER_INACTIVE", "Your account is not active.", false);
  if (!mailbox || !mailbox.active || mailbox.userId !== input.senderUserId) {
    return reject("MAILBOX_INVALID", "That mailbox is not active or is not yours.", false);
  }
  if (!sequence || !sequence.active || sequence.archived) {
    return reject("SEQUENCE_INACTIVE", "That sequence is not active in Apollo.", false);
  }

  // Daily cap on NEW contacts per mailbox (this prospect's own claim excluded).
  const usage = await mailboxUsageToday(tx, mailbox.id, now, input.capTimeZone, prospect.id);
  if (usage.used >= mailbox.dailyNewContactCap) {
    return reject(
      "MAILBOX_CAP",
      `${mailbox.emailAddress} has reached its daily cap of ${mailbox.dailyNewContactCap} new contacts.`,
      false,
    );
  }

  return { ok: true };
}

/**
 * How much of a mailbox's daily allowance of NEW contacts is spoken for:
 * enrollments started today, plus prospects claimed for this mailbox and not yet enrolled.
 */
export async function mailboxUsageToday(
  db: Db,
  mailboxId: string,
  now: Date,
  capTimeZone: string,
  excludeProspectId?: string,
): Promise<{ enrolledToday: number; claimed: number; used: number }> {
  const dayStart = startOfDayInTimeZone(now, capTimeZone);
  // Failed enrollments sent nothing, so they don't count.
  const enrolledToday = await db.enrollment.count({
    where: { mailboxId, createdAt: { gte: dayStart }, status: { not: "FAILED" } },
  });
  // A claimed prospect whose enrollment row already exists is counted above, not here.
  const claimed = await db.prospect.count({
    where: { stage: "CLAIMED", claimMailboxId: mailboxId, enrollment: { is: null }, ...(excludeProspectId ? { id: { not: excludeProspectId } } : {}) },
  });
  return { enrolledToday, claimed, used: enrolledToday + claimed };
}
