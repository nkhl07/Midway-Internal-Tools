/**
 * Idempotent enrollment.
 *
 * Phase 1 (database, one transaction per prospect):
 *   lock mailbox, prospect and company -> run the gate -> INSERT the Enrollment as
 *   PENDING with ON CONFLICT (prospectId) DO NOTHING. Only prospects whose row THIS
 *   call inserted go on to phase 2, so two jobs racing on one prospect produce
 *   exactly one Apollo call for it.
 *
 * Phase 2 (Apollo): create contacts with run_dedupe=true, then add them to the
 *   sequence with every "enroll anyway" flag false.
 *
 * Phase 3 (database): ACTIVE for contacts Apollo confirms, FAILED with Apollo's
 *   reason for contacts it skipped. A FAILED enrollment is never retried
 *   automatically and never into a different sequence.
 *
 * If Apollo's answer is unknown (network error, 5xx, rate limit), the row stays
 * PENDING. recoverPendingEnrollments() later asks Apollo what actually happened
 * before deciding, so an uncertain call can never turn into a second enrollment.
 */
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@/generated/prisma/client";
import { ApolloApiError, type ApolloClient } from "@/server/apollo/client";
import { DRY_RUN_ID_PREFIX } from "@/server/apollo/dry-run-client";
import { audit, SYSTEM, userActor, type Actor } from "@/server/audit";
import { isUniqueViolation, Prisma, type Db, type Tx } from "@/server/db";
import { getEnv } from "@/server/env";
import { log } from "@/server/log";
import { getRules, type Rules } from "@/server/settings";
import { setStage } from "@/server/stage";
import { checkEnrollGate, type GateCode } from "./gate";
import { normalizeEmail } from "./normalize";

export type EnrollOutcome =
  | { prospectId: string; status: "ACTIVE"; enrollmentId: string }
  | { prospectId: string; status: "FAILED"; enrollmentId: string; reason: string }
  | { prospectId: string; status: "PENDING"; enrollmentId: string; reason: string }
  | { prospectId: string; status: "REJECTED"; code: GateCode | "LOST_RACE"; reason: string };

export type EnrollBatchInput = {
  prospectIds: string[];
  /** The sender who clicked Enroll. Must own every prospect. */
  senderUserId: string;
  /** Identifies this job. Also stored on each Enrollment row. */
  batchId?: string;
  now?: Date;
  capTimeZone?: string;
};

export type EnrollBatchResult = { batchId: string; outcomes: EnrollOutcome[] };

type Reserved = {
  enrollmentId: string;
  prospectId: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  title: string | null;
  linkedinUrl: string | null;
  companyName: string | null;
  apolloOrgId: string | null;
  existingContactId: string | null;
  sequenceId: string;
  apolloSequenceId: string;
  mailboxId: string;
  apolloEmailAccountId: string;
};

const TX_OPTIONS = { maxWait: 15_000, timeout: 60_000 } as const;

/** Gate rejections after which the prospect should leave the claimable pool for good. */
const DO_NOT_CONTACT_CODES: ReadonlySet<string> = new Set(["SUPPRESSED", "ALREADY_EMAILED", "COMPANY_DO_NOT_CONTACT", "DUPLICATE_PERSON"]);

/** Phase 1 for one prospect. */
async function reserve(
  prisma: PrismaClient,
  prospectId: string,
  input: EnrollBatchInput,
  batchId: string,
  rules: Rules,
): Promise<{ reserved: Reserved } | { outcome: EnrollOutcome }> {
  const now = input.now ?? new Date();
  return prisma.$transaction(async (tx: Tx) => {
    // Lock order matches claim.ts: mailbox, then prospect, then company.
    const pre = await tx.prospect.findUnique({ where: { id: prospectId }, select: { claimMailboxId: true, claimSequenceId: true } });
    if (!pre) return { outcome: { prospectId, status: "REJECTED" as const, code: "NOT_FOUND" as const, reason: "This prospect no longer exists." } };
    if (pre.claimMailboxId) await tx.$queryRaw`SELECT "id" FROM "Mailbox" WHERE "id" = ${pre.claimMailboxId} FOR UPDATE`;
    const locked = await tx.$queryRaw<{ companyId: string | null }[]>`
      SELECT "companyId" FROM "Prospect" WHERE "id" = ${prospectId} FOR UPDATE`;
    const companyId = locked[0]?.companyId ?? null;
    if (companyId) await tx.$queryRaw`SELECT "id" FROM "Company" WHERE "id" = ${companyId} FOR UPDATE`;

    // Re-read under lock: the claim may have changed while we waited.
    const prospect = await tx.prospect.findUnique({
      where: { id: prospectId },
      include: { company: true, claimSequence: true, claimMailbox: true },
    });
    if (!prospect) return { outcome: { prospectId, status: "REJECTED" as const, code: "NOT_FOUND" as const, reason: "This prospect no longer exists." } };
    if (!prospect.claimSequence || !prospect.claimMailbox) {
      const existing = await tx.enrollment.findUnique({ where: { prospectId }, select: { id: true } });
      return {
        outcome: existing
          ? { prospectId, status: "REJECTED" as const, code: "ALREADY_ENROLLED" as const, reason: "This prospect has already been enrolled in a sequence." }
          : { prospectId, status: "REJECTED" as const, code: "WRONG_STAGE" as const, reason: "This prospect is not claimed for a sequence and mailbox." },
      };
    }

    const gate = await checkEnrollGate(tx, {
      prospectId,
      senderUserId: input.senderUserId,
      mailboxId: prospect.claimMailbox.id,
      sequenceId: prospect.claimSequence.id,
      mode: "enroll",
      rules,
      capTimeZone: input.capTimeZone ?? getEnv().capTimezone,
      now,
    });
    if (!gate.ok) {
      if (DO_NOT_CONTACT_CODES.has(gate.code) && prospect.stage === "CLAIMED") {
        await tx.prospect.update({ where: { id: prospectId }, data: { claimSequenceId: null, claimMailboxId: null } });
        await setStage(tx, prospectId, "DO_NOT_CONTACT", SYSTEM, gate.message);
      }
      return { outcome: { prospectId, status: "REJECTED" as const, code: gate.code, reason: gate.message } };
    }

    // INSERT ... ON CONFLICT ("prospectId") DO NOTHING. count = 0 means another job got here first.
    const enrollmentId = randomUUID();
    const inserted = await tx.enrollment.createMany({
      data: [
        {
          id: enrollmentId,
          prospectId,
          sequenceId: prospect.claimSequence.id,
          senderUserId: input.senderUserId,
          mailboxId: prospect.claimMailbox.id,
          status: "PENDING",
          source: "APP",
          batchId,
          createdAt: now,
        },
      ],
      skipDuplicates: true,
    });
    if (inserted.count === 0) {
      return { outcome: { prospectId, status: "REJECTED" as const, code: "LOST_RACE" as const, reason: "Another enroll job is already handling this prospect." } };
    }

    // First sender to enroll anyone at a company becomes its owner.
    if (prospect.company && !prospect.company.ownerUserId) {
      await tx.company.update({ where: { id: prospect.company.id }, data: { ownerUserId: input.senderUserId, ownedAt: now } });
      await audit(tx, {
        actor: userActor(input.senderUserId),
        action: "COMPANY_OWNER_SET",
        entityType: "Company",
        entityId: prospect.company.id,
        payload: { ownerUserId: input.senderUserId, via: "first enrollment" },
      });
    }
    await audit(tx, {
      actor: userActor(input.senderUserId),
      action: "ENROLLMENT_CREATED",
      entityType: "Enrollment",
      entityId: enrollmentId,
      payload: { prospectId, sequenceId: prospect.claimSequence.id, mailboxId: prospect.claimMailbox.id, batchId },
    });

    return {
      reserved: {
        enrollmentId,
        prospectId,
        email: prospect.email!,
        firstName: prospect.firstName,
        lastName: prospect.lastName,
        title: prospect.title,
        linkedinUrl: prospect.linkedinUrl,
        companyName: prospect.company?.name ?? null,
        apolloOrgId: prospect.company?.apolloOrgId ?? null,
        existingContactId: prospect.apolloContactId,
        sequenceId: prospect.claimSequence.id,
        apolloSequenceId: prospect.claimSequence.apolloSequenceId,
        mailboxId: prospect.claimMailbox.id,
        apolloEmailAccountId: prospect.claimMailbox.apolloEmailAccountId,
      },
    };
  }, TX_OPTIONS);
}

async function markActive(prisma: PrismaClient, r: Reserved, apolloContactId: string | null, dryRun: boolean, now: Date) {
  await prisma.$transaction(async (tx) => {
    const updated = await tx.enrollment.updateMany({
      where: { id: r.enrollmentId, status: "PENDING" },
      data: { status: "ACTIVE", enrolledAt: now, currentStep: 1, error: null, apolloStatus: dryRun ? "dry-run" : "active" },
    });
    if (updated.count === 0) return;
    if (apolloContactId && !dryRun) {
      await tx.prospect.updateMany({ where: { id: r.prospectId, apolloContactId: null }, data: { apolloContactId } });
    }
    await setStage(tx, r.prospectId, "IN_SEQUENCE", SYSTEM, dryRun ? "enrolled (dry run)" : "enrolled");
    await audit(tx, { actor: SYSTEM, action: "ENROLLMENT_ACTIVATED", entityType: "Enrollment", entityId: r.enrollmentId, payload: { apolloContactId, dryRun } });
  }, TX_OPTIONS);
}

async function markFailed(prisma: PrismaClient, r: Reserved, reason: string) {
  await prisma.$transaction(async (tx) => {
    const updated = await tx.enrollment.updateMany({
      where: { id: r.enrollmentId, status: "PENDING" },
      data: { status: "FAILED", error: reason.slice(0, 500) },
    });
    if (updated.count === 0) return;
    await audit(tx, { actor: SYSTEM, action: "ENROLLMENT_FAILED", entityType: "Enrollment", entityId: r.enrollmentId, payload: { reason } });
  }, TX_OPTIONS);
}

async function markUnconfirmed(prisma: PrismaClient, rows: Reserved[], reason: string) {
  await prisma.enrollment.updateMany({
    where: { id: { in: rows.map((r) => r.enrollmentId) }, status: "PENDING" },
    data: { error: `Unconfirmed: ${reason}`.slice(0, 500) },
  });
}

/** A 4xx other than 429 means Apollo refused the request outright: nothing was enrolled. */
function isDefinitiveRefusal(err: unknown): boolean {
  return err instanceof ApolloApiError && err.status >= 400 && err.status < 500 && err.status !== 429;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Enroll claimed prospects. Safe to call twice with the same prospects, from two
 * processes, at the same moment.
 */
export async function enrollBatch(prisma: PrismaClient, apollo: ApolloClient, input: EnrollBatchInput): Promise<EnrollBatchResult> {
  const batchId = input.batchId ?? randomUUID();
  const now = input.now ?? new Date();
  const rules = await getRules(prisma);
  const sender = await prisma.user.findUnique({ where: { id: input.senderUserId }, select: { apolloUserId: true } });
  const outcomes: EnrollOutcome[] = [];
  const reserved: Reserved[] = [];

  // Phase 1. Sorted so two batches lock prospects in the same order.
  for (const prospectId of [...new Set(input.prospectIds)].sort()) {
    const r = await reserve(prisma, prospectId, input, batchId, rules);
    if ("reserved" in r) reserved.push(r.reserved);
    else outcomes.push(r.outcome);
  }
  if (reserved.length === 0) return { batchId, outcomes };

  // Phases 2 and 3, one Apollo sequence + mailbox at a time.
  const groups = new Map<string, Reserved[]>();
  for (const r of reserved) {
    const key = `${r.apolloSequenceId}|${r.apolloEmailAccountId}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }

  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i += 100) {
      const chunk = group.slice(i, i + 100);
      const contactIdByProspect = new Map<string, string>();

      // 2a. Contacts.
      const needContact = chunk.filter((r) => !r.existingContactId);
      for (const r of chunk) if (r.existingContactId) contactIdByProspect.set(r.prospectId, r.existingContactId);
      if (needContact.length > 0) {
        try {
          const res = await apollo.bulkCreateContacts({
            run_dedupe: true,
            owner_id: sender?.apolloUserId ?? undefined,
            contacts: needContact.map((r) => ({
              email: r.email,
              first_name: r.firstName ?? undefined,
              last_name: r.lastName ?? undefined,
              title: r.title ?? undefined,
              organization_name: r.companyName ?? undefined,
              organization_id: r.apolloOrgId ?? undefined,
              linkedin_url: r.linkedinUrl ?? undefined,
            })),
          });
          const byEmail = new Map<string, string>();
          for (const c of [...(res.created_contacts ?? []), ...(res.existing_contacts ?? [])]) {
            if (c.email) byEmail.set(normalizeEmail(c.email), c.id);
          }
          for (const r of needContact) {
            const id = byEmail.get(normalizeEmail(r.email));
            if (id) contactIdByProspect.set(r.prospectId, id);
          }
        } catch (err) {
          // No contact was enrolled yet, so every row in this chunk is safely FAILED...
          if (isDefinitiveRefusal(err)) {
            for (const r of chunk) {
              await markFailed(prisma, r, `Apollo refused contact creation: ${errorText(err)}`);
              outcomes.push({ prospectId: r.prospectId, status: "FAILED", enrollmentId: r.enrollmentId, reason: errorText(err) });
            }
          } else {
            // ...unless we can't tell what Apollo did. Contact creation alone never sends email,
            // but we keep the rows PENDING so recovery re-checks before anything else happens.
            await markUnconfirmed(prisma, chunk, errorText(err));
            for (const r of chunk) outcomes.push({ prospectId: r.prospectId, status: "PENDING", enrollmentId: r.enrollmentId, reason: errorText(err) });
            log.error("enroll.contacts_unconfirmed", { batchId, error: errorText(err), count: chunk.length });
          }
          continue;
        }
      }

      // Contacts Apollo did not return, or that are already linked to another prospect.
      const ready: Reserved[] = [];
      for (const r of chunk) {
        const contactId = contactIdByProspect.get(r.prospectId);
        if (!contactId) {
          await markFailed(prisma, r, "Apollo did not return a contact for this email.");
          outcomes.push({ prospectId: r.prospectId, status: "FAILED", enrollmentId: r.enrollmentId, reason: "Apollo did not return a contact for this email." });
          continue;
        }
        if (!contactId.startsWith(DRY_RUN_ID_PREFIX) && !r.existingContactId) {
          try {
            await prisma.prospect.update({ where: { id: r.prospectId }, data: { apolloContactId: contactId } });
          } catch (err) {
            if (!isUniqueViolation(err)) throw err;
            const reason = "Apollo matched this email to a contact that belongs to another prospect.";
            await markFailed(prisma, r, reason);
            outcomes.push({ prospectId: r.prospectId, status: "FAILED", enrollmentId: r.enrollmentId, reason });
            continue;
          }
        }
        ready.push(r);
      }
      if (ready.length === 0) continue;

      // 2b. Enroll.
      const first = ready[0]!;
      try {
        const res = await apollo.addContactsToSequence({
          sequence_id: first.apolloSequenceId,
          contact_ids: ready.map((r) => contactIdByProspect.get(r.prospectId)!),
          send_email_from_email_account_id: first.apolloEmailAccountId,
          user_id: sender?.apolloUserId ?? undefined,
          sequence_active_in_other_campaigns: false,
          sequence_finished_in_other_campaigns: false,
          // Our own per-company limit is enforced by the gate. Apollo's flag is
          // all-or-nothing, so it is only left on when our limit is 1.
          sequence_same_company_in_same_campaign: rules.maxActiveProspectsPerCompany > 1,
          sequence_unverified_email: !rules.requireVerifiedEmail,
          sequence_no_email: false,
          sequence_job_change: false,
        });
        const dryRun = apollo.kind === "dry-run";
        const added = new Set((res.contacts ?? []).map((c) => c.id));
        const skipped = res.skipped_contact_ids ?? {};
        for (const r of ready) {
          const contactId = contactIdByProspect.get(r.prospectId)!;
          if (added.has(contactId)) {
            await markActive(prisma, r, contactId, dryRun, now);
            outcomes.push({ prospectId: r.prospectId, status: "ACTIVE", enrollmentId: r.enrollmentId });
          } else {
            const raw = skipped[contactId];
            const reason = typeof raw === "string" ? raw : raw ? JSON.stringify(raw) : "not_confirmed_by_apollo";
            const detail = res.skipped_contact_details?.[contactId];
            const text = detail ? `${reason} ${JSON.stringify(detail)}` : reason;
            await markFailed(prisma, r, `Apollo skipped: ${text}`);
            outcomes.push({ prospectId: r.prospectId, status: "FAILED", enrollmentId: r.enrollmentId, reason: text });
          }
        }
      } catch (err) {
        if (isDefinitiveRefusal(err)) {
          for (const r of ready) {
            await markFailed(prisma, r, `Apollo refused enrollment: ${errorText(err)}`);
            outcomes.push({ prospectId: r.prospectId, status: "FAILED", enrollmentId: r.enrollmentId, reason: errorText(err) });
          }
        } else {
          await markUnconfirmed(prisma, ready, errorText(err));
          for (const r of ready) outcomes.push({ prospectId: r.prospectId, status: "PENDING", enrollmentId: r.enrollmentId, reason: errorText(err) });
          log.error("enroll.unconfirmed", { batchId, error: errorText(err), count: ready.length });
        }
      }
    }
  }
  return { batchId, outcomes };
}

/**
 * Settle enrollments stuck in PENDING (worker crash, or Apollo's answer was lost).
 * Never calls add_contact_ids: it only asks Apollo whether the contact is in the
 * sequence, then records ACTIVE or FAILED accordingly.
 */
export async function recoverPendingEnrollments(
  prisma: PrismaClient,
  apollo: ApolloClient,
  opts: { olderThanMs?: number; now?: Date } = {},
): Promise<{ activated: number; failed: number; stillPending: number }> {
  const now = opts.now ?? new Date();
  const cutoff = new Date(now.getTime() - (opts.olderThanMs ?? 5 * 60_000));
  const pending = await prisma.enrollment.findMany({
    where: { status: "PENDING", createdAt: { lte: cutoff } },
    include: { prospect: true, sequence: true, mailbox: true },
    take: 200,
  });
  const result = { activated: 0, failed: 0, stillPending: 0 };
  for (const e of pending) {
    if (!e.prospect.email) {
      result.stillPending += 1;
      continue;
    }
    try {
      const res = await apollo.searchContacts({ q_keywords: e.prospect.email, per_page: 10 });
      const contact = (res.contacts ?? []).find((c) => c.email && normalizeEmail(c.email) === e.prospect.emailNormalized);
      const inSequence = contact?.contact_campaign_statuses?.some((s) => s.emailer_campaign_id === e.sequence.apolloSequenceId) ?? false;
      const r: Reserved = {
        enrollmentId: e.id, prospectId: e.prospectId, email: e.prospect.email, firstName: null, lastName: null, title: null,
        linkedinUrl: null, companyName: null, apolloOrgId: null, existingContactId: e.prospect.apolloContactId,
        sequenceId: e.sequenceId, apolloSequenceId: e.sequence.apolloSequenceId, mailboxId: e.mailboxId ?? "",
        apolloEmailAccountId: e.mailbox?.apolloEmailAccountId ?? "",
      };
      if (inSequence && contact) {
        await markActive(prisma, r, contact.id, false, now);
        result.activated += 1;
      } else {
        await markFailed(prisma, r, "Enrollment was never confirmed by Apollo (checked: contact is not in the sequence).");
        result.failed += 1;
      }
    } catch (err) {
      result.stillPending += 1;
      log.warn("enroll.recover_failed", { enrollmentId: e.id, error: errorText(err) });
    }
  }
  return result;
}

/**
 * A company belongs to the first sender to enroll someone there. When the only
 * enrollment behind that ownership is discarded, the company is free again.
 */
async function freeCompanyIfUnused(tx: Tx, prospectId: string, actor: Actor, via: string): Promise<void> {
  const prospect = await tx.prospect.findUnique({ where: { id: prospectId }, select: { company: { select: { id: true, ownerUserId: true } } } });
  const company = prospect?.company;
  if (!company?.ownerUserId) return;
  const remaining = await tx.enrollment.count({ where: { prospect: { companyId: company.id } } });
  if (remaining > 0) return;
  await tx.company.update({ where: { id: company.id }, data: { ownerUserId: null, ownedAt: null } });
  await audit(tx, { actor, action: "COMPANY_OWNER_SET", entityType: "Company", entityId: company.id, payload: { ownerUserId: null, previousOwner: company.ownerUserId, via } });
}

/**
 * Admin action: discard a FAILED enrollment so the prospect can be claimed again.
 * This is the only way a failed prospect returns to the pool, and it is audited.
 */
export async function releaseFailedEnrollment(
  prisma: PrismaClient,
  input: { enrollmentId: string; adminUserId: string },
): Promise<{ ok: true } | { ok: false; message: string }> {
  return prisma.$transaction(async (tx) => {
    const e = await tx.enrollment.findUnique({ where: { id: input.enrollmentId } });
    if (!e) return { ok: false as const, message: "Enrollment not found." };
    if (e.status !== "FAILED") return { ok: false as const, message: "Only a failed enrollment can be released." };
    const sent = await tx.emailMessage.count({ where: { enrollmentId: e.id } });
    if (sent > 0) return { ok: false as const, message: "Emails exist for this enrollment, so it cannot be released." };
    await tx.enrollment.delete({ where: { id: e.id } });
    // Stage first: the database refuses a CLAIMED row without an owner.
    await setStage(tx, e.prospectId, "READY", userActor(input.adminUserId), "failed enrollment released by admin");
    await tx.prospect.update({
      where: { id: e.prospectId },
      data: { ownerUserId: null, claimedAt: null, claimSequenceId: null, claimMailboxId: null },
    });
    await freeCompanyIfUnused(tx, e.prospectId, userActor(input.adminUserId), "failed enrollment released");
    await audit(tx, {
      actor: userActor(input.adminUserId),
      action: "ENROLLMENT_RELEASED",
      entityType: "Enrollment",
      entityId: e.id,
      payload: { prospectId: e.prospectId, sequenceId: e.sequenceId, error: e.error } satisfies Prisma.InputJsonValue,
    });
    return { ok: true as const };
  }, TX_OPTIONS);
}

export type StopResult = { ok: true; message: string } | { ok: false; message: string };

/**
 * Stop a prospect's sequence in Apollo (no further steps are sent) and record it.
 * Apollo may finish the stop asynchronously; the next sync confirms the contact's status.
 */
export async function stopEnrollment(
  prisma: PrismaClient,
  apollo: ApolloClient,
  input: { prospectId: string; userId: string; now?: Date },
): Promise<StopResult> {
  const now = input.now ?? new Date();
  const e = await prisma.enrollment.findUnique({ where: { prospectId: input.prospectId }, include: { prospect: true, sequence: true } });
  if (!e) return { ok: false, message: "This prospect is not in a sequence." };
  if (e.status === "STOPPED" || e.status === "FINISHED") return { ok: true, message: "The sequence had already ended." };
  if (e.status === "PENDING") return { ok: false, message: "This enrollment is still being confirmed with Apollo. Try again after the next sync." };
  if (e.status === "FAILED") return { ok: false, message: "This enrollment failed, so there is nothing to stop." };

  const isDryRun = e.apolloStatus === "dry-run";
  if (!isDryRun) {
    if (!e.prospect.apolloContactId) return { ok: false, message: "No Apollo contact is linked to this prospect, so the sequence cannot be stopped from here." };
    // Throws on failure: the enrollment then stays as it is and the caller reports the error.
    await apollo.removeOrStopContacts({ emailer_campaign_ids: [e.sequence.apolloSequenceId], contact_ids: [e.prospect.apolloContactId], mode: "stop" });
  }
  await prisma.$transaction(async (tx) => {
    const updated = await tx.enrollment.updateMany({
      where: { id: e.id, status: { in: ["ACTIVE", "PAUSED"] } },
      data: { status: "STOPPED", stoppedAt: now, stoppedByUserId: input.userId, stopError: null },
    });
    if (updated.count === 0) return;
    // No reply had arrived: the prospect leaves the active columns of the pipeline.
    if (e.prospect.stage === "IN_SEQUENCE" || e.prospect.stage === "OPENED") {
      await setStage(tx, e.prospectId, "FINISHED_NO_REPLY", userActor(input.userId), "sequence stopped");
    }
    await closeUnsentMessages(tx, { enrollmentId: e.id }, "Sequence stopped before this step was due");
    await audit(tx, {
      actor: userActor(input.userId),
      action: "ENROLLMENT_STOPPED",
      entityType: "Enrollment",
      entityId: e.id,
      payload: { prospectId: e.prospectId, sequenceId: e.sequenceId, dryRun: isDryRun || apollo.kind === "dry-run" },
    });
  }, TX_OPTIONS);
  return { ok: true, message: "Sequence stopped. No further emails will be sent to this person." };
}

/**
 * Emails still marked as scheduled that will never be sent: their sequence has
 * ended, or (with `overdueBefore`) they are long past due and Apollo no longer
 * lists them, as happens when someone stops a contact in Apollo's own UI. Apollo
 * drops such emails from its list, so the sync would not hear about them again;
 * without this they would show as "Scheduled" forever. If Apollo does report one
 * again later, the sync simply overwrites the status.
 */
export async function closeUnsentMessages(
  db: Db,
  scope: { enrollmentId: string } | { overdueBefore: Date | null },
  reason = "Sequence ended before this step was due",
): Promise<number> {
  const result = await db.emailMessage.updateMany({
    where: {
      status: { in: ["SCHEDULED", "DRAFTED"] },
      ...("enrollmentId" in scope
        ? { enrollmentId: scope.enrollmentId }
        : { OR: [{ enrollment: { status: { in: ["STOPPED", "FINISHED"] } } }, ...(scope.overdueBefore ? [{ scheduledAt: { lt: scope.overdueBefore } }] : [])] }),
    },
    data: { status: "NOT_SENT", notSentReason: reason },
  });
  return result.count;
}

/**
 * Admin action: undo enrollments that were only ever recorded in dry-run mode, so
 * the same prospects can be enrolled for real. Nothing was sent to Apollo for them.
 */
export async function purgeDryRunEnrollments(prisma: PrismaClient, input: { adminUserId: string }): Promise<number> {
  const rows = await prisma.enrollment.findMany({ where: { apolloStatus: "dry-run", source: "APP" }, select: { id: true, prospectId: true, sequenceId: true } });
  let purged = 0;
  for (const row of rows) {
    await prisma.$transaction(async (tx) => {
      const sent = await tx.emailMessage.count({ where: { enrollmentId: row.id } });
      if (sent > 0) return; // real emails exist: this was not a pure dry run
      const prospect = await tx.prospect.findUnique({ where: { id: row.prospectId }, select: { stage: true } });
      await tx.enrollment.delete({ where: { id: row.id } });
      if (prospect && ["CLAIMED", "IN_SEQUENCE"].includes(prospect.stage)) {
        await setStage(tx, row.prospectId, "READY", userActor(input.adminUserId), "dry-run enrollment discarded");
        await tx.prospect.update({ where: { id: row.prospectId }, data: { ownerUserId: null, claimedAt: null, claimSequenceId: null, claimMailboxId: null } });
      }
      await freeCompanyIfUnused(tx, row.prospectId, userActor(input.adminUserId), "dry-run purge");
      await audit(tx, {
        actor: userActor(input.adminUserId),
        action: "ENROLLMENT_RELEASED",
        entityType: "Enrollment",
        entityId: row.id,
        payload: { prospectId: row.prospectId, sequenceId: row.sequenceId, reason: "dry-run purge" },
      });
      purged += 1;
    }, TX_OPTIONS);
  }
  return purged;
}
