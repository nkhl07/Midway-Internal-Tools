import type { Suppression, SuppressionReason, SuppressionType } from "@/generated/prisma/client";
import { audit, type Actor } from "@/server/audit";
import type { Db } from "@/server/db";
import { emailDomain, normalizeDomain, normalizeEmail } from "./normalize";

/**
 * The suppression entry that blocks this address, if any: the email itself, the
 * email's domain, or any extra domain given (e.g. the prospect's company domain).
 */
export async function findSuppression(
  db: Db,
  email: string | null | undefined,
  extraDomains: (string | null | undefined)[] = [],
): Promise<Suppression | null> {
  const values = new Set<string>();
  if (email) {
    values.add(normalizeEmail(email));
    const d = emailDomain(email);
    if (d) values.add(d);
  }
  for (const d of extraDomains) {
    const n = normalizeDomain(d);
    if (n) values.add(n);
  }
  if (values.size === 0) return null;
  const hits = await db.suppression.findMany({ where: { value: { in: [...values] } } });
  // Prefer reporting the most specific match.
  return hits.find((h) => h.type === "EMAIL") ?? hits[0] ?? null;
}

export type AddSuppressionInput = {
  value: string;
  type: SuppressionType;
  reason: SuppressionReason;
  actor: Actor;
  note?: string;
};

/**
 * Add an email or domain to the suppression list. Idempotent: suppressing the
 * same value twice keeps the first entry. Returns null if the value is not a
 * usable email or domain.
 */
export async function addSuppression(db: Db, input: AddSuppressionInput): Promise<Suppression | null> {
  const value = input.type === "EMAIL" ? normalizeEmail(input.value) : normalizeDomain(input.value);
  if (!value || (input.type === "EMAIL" && !value.includes("@"))) return null;
  const inserted = await db.suppression.createMany({
    data: [
      {
        value,
        type: input.type,
        reason: input.reason,
        note: input.note,
        addedByUserId: input.actor.type === "USER" ? input.actor.userId : null,
      },
    ],
    skipDuplicates: true,
  });
  const row = await db.suppression.findUnique({ where: { value } });
  if (row && inserted.count > 0) {
    await audit(db, {
      actor: input.actor,
      action: "SUPPRESSION_ADDED",
      entityType: "Suppression",
      entityId: row.id,
      payload: { value, type: input.type, reason: input.reason },
    });
  }
  return row;
}
