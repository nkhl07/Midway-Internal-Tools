/**
 * Writing an enriched email onto a prospect.
 *
 * Apollo can hold two person records for one human (different apolloPersonId,
 * same email). The unique index on Prospect.emailNormalized is what stops that
 * from becoming two prospects: the second write fails, and we park the newcomer
 * as a duplicate that can never be claimed or enrolled.
 */
import type { PrismaClient } from "@/generated/prisma/client";
import { audit, SYSTEM } from "@/server/audit";
import { isUniqueViolation } from "@/server/db";
import { setStage } from "@/server/stage";
import { looksLikeEmail, normalizeEmail } from "./normalize";
import { findSuppression } from "./suppression";

export type EnrichedFields = {
  email: string | null | undefined;
  emailStatus: string | null | undefined;
  firstName?: string | null;
  lastName?: string | null;
  title?: string | null;
  seniority?: string | null;
  linkedinUrl?: string | null;
};

export type EnrichmentResult =
  | { outcome: "READY" }
  | { outcome: "UNREACHABLE"; reason: string }
  | { outcome: "SUPPRESSED"; reason: string }
  | { outcome: "DUPLICATE"; duplicateOfId: string };

export async function applyEnrichment(
  prisma: PrismaClient,
  prospectId: string,
  fields: EnrichedFields,
  opts: { requireVerifiedEmail: boolean; now?: Date },
): Promise<EnrichmentResult> {
  const now = opts.now ?? new Date();
  const email = fields.email && looksLikeEmail(fields.email) ? fields.email.trim() : null;
  const status = fields.emailStatus ?? (email ? "unknown" : "unavailable");
  const profile = {
    ...(fields.firstName ? { firstName: fields.firstName } : {}),
    ...(fields.lastName ? { lastName: fields.lastName } : {}),
    ...(fields.title ? { title: fields.title } : {}),
    ...(fields.seniority ? { seniority: fields.seniority } : {}),
    ...(fields.linkedinUrl ? { linkedinUrl: fields.linkedinUrl } : {}),
  };

  try {
    return await prisma.$transaction(async (tx) => {
      const prospect = await tx.prospect.update({
        where: { id: prospectId },
        data: {
          ...profile,
          email,
          emailNormalized: email ? normalizeEmail(email) : null,
          emailStatus: status,
          enrichedAt: now,
        },
        include: { company: { select: { domain: true, doNotContact: true } } },
      });

      if (!email) {
        await setStage(tx, prospectId, "UNREACHABLE", SYSTEM, "no email found");
        return { outcome: "UNREACHABLE" as const, reason: "No email found." };
      }
      const suppression = await findSuppression(tx, email, [prospect.company?.domain]);
      if (suppression || prospect.company?.doNotContact) {
        const reason = suppression ? `Suppressed (${suppression.value}).` : "Company is marked do-not-contact.";
        await setStage(tx, prospectId, "DO_NOT_CONTACT", SYSTEM, reason);
        return { outcome: "SUPPRESSED" as const, reason };
      }
      if (opts.requireVerifiedEmail && status !== "verified") {
        await setStage(tx, prospectId, "UNREACHABLE", SYSTEM, `email status: ${status}`);
        return { outcome: "UNREACHABLE" as const, reason: `Email is not verified (status: ${status}).` };
      }
      await setStage(tx, prospectId, "READY", SYSTEM, "enriched");
      return { outcome: "READY" as const };
    });
  } catch (err) {
    if (!email || !isUniqueViolation(err)) throw err;
  }

  // The email already belongs to another prospect. The failed transaction rolled
  // back, so record the duplicate in a fresh one, without the email.
  const existing = await prisma.prospect.findUnique({ where: { emailNormalized: normalizeEmail(email) }, select: { id: true } });
  if (!existing) {
    // The other row vanished between the two statements; extremely unlikely. Fail safe.
    throw new Error(`Email conflict for prospect ${prospectId} but no holder found; not enriching.`);
  }
  await prisma.$transaction(async (tx) => {
    await tx.prospect.update({
      where: { id: prospectId },
      data: { ...profile, email: null, emailNormalized: null, emailStatus: status, enrichedAt: now, duplicateOfId: existing.id },
    });
    await setStage(tx, prospectId, "DO_NOT_CONTACT", SYSTEM, "duplicate of another prospect with the same email");
    await audit(tx, {
      actor: SYSTEM,
      action: "PROSPECT_DUPLICATE",
      entityType: "Prospect",
      entityId: prospectId,
      payload: { duplicateOfId: existing.id },
    });
  });
  return { outcome: "DUPLICATE", duplicateOfId: existing.id };
}
