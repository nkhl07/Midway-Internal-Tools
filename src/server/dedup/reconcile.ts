/**
 * Reconciliation: compare what Apollo says happened with what our database
 * believes, import anything we did not do ourselves, and file a Conflict for
 * anything that breaks the "one person, one sequence, one sender" rule.
 *
 * Two inputs:
 *   - a contact's contact_campaign_statuses  (reconcileContact)
 *   - the imported EmailMessage rows         (detectDuplicateRecipients)
 */
import type { ConflictType, EnrollmentStatus, PrismaClient } from "@/generated/prisma/client";
import type { ApolloContact, ApolloContactCampaignStatus } from "@/server/apollo/schemas";
import { audit, SYSTEM } from "@/server/audit";
import { Prisma, type Tx } from "@/server/db";
import { setStage } from "@/server/stage";
import { parseApolloDate } from "@/server/time";
import { emailDomain, looksLikeEmail, normalizeEmail } from "./normalize";

export type ReconcileStats = { updated: number; imported: number; conflicts: number; skipped: number };

const TX_OPTIONS = { maxWait: 15_000, timeout: 60_000 } as const;

/** Stages a prospect can be in before any email has gone out. */
const PRE_SEQUENCE = new Set(["SOURCED", "READY", "CLAIMED", "UNREACHABLE"]);

export function mapApolloEnrollmentStatus(status: string | null | undefined): EnrollmentStatus {
  switch (status) {
    case "active": return "ACTIVE";
    case "paused": return "PAUSED";
    case "finished": return "FINISHED";
    case "failed": return "FINISHED"; // Apollo "failed" = bounced or blocked after sending; the sequence is over.
    default: return "ACTIVE";
  }
}

/** File a conflict once. Returns true if it was new. */
export async function fileConflict(
  tx: Tx,
  input: { type: ConflictType; dedupeKey: string; prospectId?: string | null; details: Prisma.InputJsonValue },
): Promise<boolean> {
  const res = await tx.conflict.createMany({
    data: [{ type: input.type, dedupeKey: input.dedupeKey, prospectId: input.prospectId ?? null, details: input.details }],
    skipDuplicates: true,
  });
  if (res.count === 0) return false;
  const row = await tx.conflict.findUnique({ where: { dedupeKey: input.dedupeKey }, select: { id: true } });
  if (row) {
    await audit(tx, { actor: SYSTEM, action: "CONFLICT_CREATED", entityType: "Conflict", entityId: row.id, payload: { type: input.type, dedupeKey: input.dedupeKey } });
  }
  return true;
}

async function ensureSequence(tx: Tx, apolloSequenceId: string) {
  const found = await tx.sequence.findUnique({ where: { apolloSequenceId } });
  if (found) return found;
  // The sequence sync normally runs first; this covers a sequence created seconds ago.
  await tx.sequence.createMany({ data: [{ apolloSequenceId, name: "Unknown sequence (not synced yet)" }], skipDuplicates: true });
  return (await tx.sequence.findUnique({ where: { apolloSequenceId } }))!;
}

/**
 * Bring one Apollo contact's sequence state into the database.
 * Idempotent: running it again with the same input changes nothing.
 */
export async function reconcileContact(prisma: PrismaClient, contact: ApolloContact, now: Date = new Date()): Promise<ReconcileStats> {
  const stats: ReconcileStats = { updated: 0, imported: 0, conflicts: 0, skipped: 0 };
  const statuses = [...(contact.contact_campaign_statuses ?? [])].sort((a, b) => (a.added_at ?? "").localeCompare(b.added_at ?? ""));
  if (statuses.length === 0) return stats;
  const email = contact.email && looksLikeEmail(contact.email) ? contact.email.trim() : null;
  const emailNormalized = email ? normalizeEmail(email) : null;

  await prisma.$transaction(async (tx) => {
    // ── Find (or import) the prospect ────────────────────────────────────────
    let prospect =
      (await tx.prospect.findUnique({ where: { apolloContactId: contact.id } })) ??
      (emailNormalized ? await tx.prospect.findUnique({ where: { emailNormalized } }) : null) ??
      (contact.person_id ? await tx.prospect.findUnique({ where: { apolloPersonId: contact.person_id } }) : null);

    if (!prospect) {
      if (!email || !emailNormalized) {
        stats.skipped += 1; // nothing to key on; cannot be emailed either
        return;
      }
      const domain = emailDomain(email);
      const company =
        (contact.organization_id ? await tx.company.findUnique({ where: { apolloOrgId: contact.organization_id } }) : null) ??
        (domain ? await tx.company.findUnique({ where: { domain } }) : null);
      prospect = await tx.prospect.create({
        data: {
          apolloPersonId: contact.person_id ?? null,
          apolloContactId: contact.id,
          firstName: contact.first_name ?? null,
          lastName: contact.last_name ?? null,
          title: contact.title ?? null,
          linkedinUrl: contact.linkedin_url ?? null,
          email,
          emailNormalized,
          emailStatus: contact.email_status ?? null,
          companyId: company?.id ?? null,
          stage: "SOURCED",
          notes: "Imported from Apollo: this contact was added to a sequence outside the app.",
        },
      });
      await tx.prospectStageEvent.create({ data: { prospectId: prospect.id, fromStage: null, toStage: "SOURCED", actorType: "SYSTEM", reason: "imported from Apollo" } });
    } else if (!prospect.apolloContactId) {
      const taken = await tx.prospect.findUnique({ where: { apolloContactId: contact.id }, select: { id: true } });
      if (!taken) prospect = await tx.prospect.update({ where: { id: prospect.id }, data: { apolloContactId: contact.id } });
    }
    // Lock the prospect so a concurrent enroll job can't interleave.
    await tx.$queryRaw`SELECT "id" FROM "Prospect" WHERE "id" = ${prospect.id} FOR UPDATE`;

    // ── Each Apollo-side enrollment ──────────────────────────────────────────
    for (const s of statuses) {
      const sequence = await ensureSequence(tx, s.emailer_campaign_id);
      const existing = await tx.enrollment.findUnique({ where: { prospectId: prospect.id }, include: { sequence: true, sender: { select: { name: true } } } });
      const apolloUserId = s.send_email_from_user_id ?? s.added_by_user_id ?? null;
      const sender = apolloUserId ? await tx.user.findUnique({ where: { apolloUserId } }) : null;
      const mailbox = s.send_email_from_email_account_id
        ? await tx.mailbox.findUnique({ where: { apolloEmailAccountId: s.send_email_from_email_account_id } })
        : null;
      const mapped = mapApolloEnrollmentStatus(s.status);

      if (!existing) {
        // Enrolled in Apollo without going through the app: import it, then flag it.
        const created = await tx.enrollment.create({
          data: {
            prospectId: prospect.id,
            sequenceId: sequence.id,
            senderUserId: sender?.id ?? null,
            mailboxId: mailbox?.id ?? null,
            status: mapped,
            source: "APOLLO_UI_IMPORT",
            apolloStatus: s.status ?? null,
            currentStep: s.current_step_position ?? null,
            createdAt: parseApolloDate(s.added_at) ?? now,
            enrolledAt: parseApolloDate(s.added_at) ?? now,
            finishedAt: parseApolloDate(s.finished_at),
          },
        });
        stats.imported += 1;
        await audit(tx, {
          actor: SYSTEM,
          action: "ENROLLMENT_IMPORTED",
          entityType: "Enrollment",
          entityId: created.id,
          payload: { prospectId: prospect.id, apolloContactId: contact.id, apolloSequenceId: s.emailer_campaign_id, apolloUserId },
        });
        if (PRE_SEQUENCE.has(prospect.stage)) {
          const previousOwner = prospect.ownerUserId;
          await tx.prospect.update({
            where: { id: prospect.id },
            data: { ownerUserId: sender?.id ?? previousOwner, claimSequenceId: null, claimMailboxId: null },
          });
          await setStage(tx, prospect.id, "IN_SEQUENCE", SYSTEM, "enrolled outside the app");
          prospect = { ...prospect, stage: "IN_SEQUENCE" };
        }
        if (prospect.companyId && sender) {
          await tx.company.updateMany({ where: { id: prospect.companyId, ownerUserId: null }, data: { ownerUserId: sender.id, ownedAt: now } });
        }
        if (
          await fileConflict(tx, {
            type: "ENROLLED_OUTSIDE_APP",
            dedupeKey: `outside:${contact.id}:${s.emailer_campaign_id}`,
            prospectId: prospect.id,
            details: {
              email,
              apolloContactId: contact.id,
              sequence: { apolloSequenceId: s.emailer_campaign_id, name: sequence.name },
              addedBy: sender?.name ?? apolloUserId ?? "unknown",
              addedAt: s.added_at ?? null,
            },
          })
        ) {
          stats.conflicts += 1;
        }
        continue;
      }

      if (existing.sequenceId === sequence.id) {
        // The enrollment we know about. Bring its status up to date.
        const next = nextStatus(existing.status, mapped);
        const data: Prisma.EnrollmentUpdateInput = {
          apolloStatus: s.status ?? null,
          currentStep: s.current_step_position ?? existing.currentStep,
        };
        if (next !== existing.status) {
          data.status = next;
          if (existing.status === "PENDING" || existing.status === "FAILED") {
            data.enrolledAt = existing.enrolledAt ?? parseApolloDate(s.added_at) ?? now;
            data.error = null;
          }
        }
        if (next === "FINISHED" && !existing.finishedAt) data.finishedAt = parseApolloDate(s.finished_at) ?? now;
        const changed =
          next !== existing.status ||
          (s.status ?? null) !== existing.apolloStatus ||
          (s.current_step_position ?? existing.currentStep) !== existing.currentStep;
        if (changed) {
          await tx.enrollment.update({ where: { id: existing.id }, data });
          stats.updated += 1;
          if ((existing.status === "PENDING" || existing.status === "FAILED") && PRE_SEQUENCE.has(prospect.stage)) {
            await setStage(tx, prospect.id, "IN_SEQUENCE", SYSTEM, "Apollo confirms the enrollment");
            prospect = { ...prospect, stage: "IN_SEQUENCE" };
          }
        }
        continue;
      }

      // A second sequence for a person who already has an enrollment: the rule is broken.
      if (
        await fileConflict(tx, {
          type: "DUPLICATE_RECIPIENT",
          dedupeKey: `dup:${emailNormalized ?? contact.id}:${s.emailer_campaign_id}`,
          prospectId: prospect.id,
          details: {
            email,
            apolloContactId: contact.id,
            first: { sequence: existing.sequence.name, sender: existing.sender?.name ?? "unknown", source: existing.source },
            second: {
              sequence: sequence.name,
              apolloSequenceId: s.emailer_campaign_id,
              sender: sender?.name ?? apolloUserId ?? "unknown",
              status: s.status ?? null,
              addedAt: s.added_at ?? null,
            },
          },
        })
      ) {
        stats.conflicts += 1;
      }
    }
  }, TX_OPTIONS);
  return stats;
}

/**
 * What our status becomes given Apollo's. A stop we issued stays STOPPED unless
 * Apollo shows the contact active again; nothing moves backwards out of FINISHED.
 */
function nextStatus(current: EnrollmentStatus, apollo: EnrollmentStatus): EnrollmentStatus {
  if (current === "STOPPED") return apollo === "ACTIVE" ? "ACTIVE" : "STOPPED";
  if (current === "FINISHED") return "FINISHED";
  return apollo;
}

export function statusForTests(current: EnrollmentStatus, apollo: EnrollmentStatus): EnrollmentStatus {
  return nextStatus(current, apollo);
}

/**
 * Message-level check: any address that received outreach from more than one
 * sequence or more than one sender. Catches duplicates even when the contact
 * records were merged or deleted in Apollo.
 */
export async function detectDuplicateRecipients(prisma: PrismaClient): Promise<number> {
  const rows = await prisma.$queryRaw<{ email: string; sequences: bigint; senders: bigint; messages: bigint }[]>`
    SELECT "toEmailNormalized" AS email,
           COUNT(DISTINCT "sequenceId") AS sequences,
           COUNT(DISTINCT COALESCE("senderUserId", "fromEmail")) AS senders,
           COUNT(*) AS messages
      FROM "EmailMessage"
     WHERE "status" NOT IN ('DRAFTED', 'NOT_SENT')
     GROUP BY "toEmailNormalized"
    HAVING COUNT(DISTINCT "sequenceId") > 1 OR COUNT(DISTINCT COALESCE("senderUserId", "fromEmail")) > 1`;
  let filed = 0;
  for (const row of rows) {
    const created = await prisma.$transaction(async (tx) => {
      const prospect = await tx.prospect.findUnique({ where: { emailNormalized: row.email }, select: { id: true } });
      const messages = await tx.emailMessage.findMany({
        where: { toEmailNormalized: row.email },
        select: { apolloMessageId: true, fromEmail: true, stepNumber: true, sentAt: true, sequence: { select: { name: true } }, sender: { select: { name: true } } },
        orderBy: { sentAt: "asc" },
        take: 20,
      });
      return fileConflict(tx, {
        type: "DUPLICATE_RECIPIENT",
        dedupeKey: `dupmsg:${row.email}`,
        prospectId: prospect?.id,
        details: {
          email: row.email,
          sequences: Number(row.sequences),
          senders: Number(row.senders),
          messages: messages.map((m) => ({
            id: m.apolloMessageId,
            sequence: m.sequence?.name ?? null,
            sender: m.sender?.name ?? m.fromEmail ?? null,
            step: m.stepNumber,
            sentAt: m.sentAt?.toISOString() ?? null,
          })),
        },
      });
    }, TX_OPTIONS);
    if (created) filed += 1;
  }
  return filed;
}

export type { ApolloContactCampaignStatus };
