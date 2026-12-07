/** Admin management of the suppression list: add, import from CSV, remove. */
import type { PrismaClient, SuppressionReason } from "@/generated/prisma/client";
import { parseCsv } from "@/lib/csv";
import { audit, userActor } from "@/server/audit";
import { looksLikeEmail, normalizeDomain, normalizeEmail } from "@/server/dedup/normalize";
import { addSuppression } from "@/server/dedup/suppression";
import type { AdminResult } from "./members";

export const IMPORT_MAX_ROWS = 10_000;
/** Reasons an admin may pick. Bounces are recorded by the sync, not by hand. */
export const ADMIN_REASONS: readonly SuppressionReason[] = ["MANUAL", "EXISTING_CLIENT", "NOT_INTERESTED", "UNSUBSCRIBED"];

export type ParsedEntry = { value: string; type: "EMAIL" | "DOMAIN" };

/** An email address or a domain, normalized; null when it is neither. */
export function parseSuppressionValue(raw: string): ParsedEntry | null {
  const v = raw.trim();
  if (!v) return null;
  if (v.includes("@") && !/^https?:\/\//i.test(v)) return looksLikeEmail(v) ? { value: normalizeEmail(v), type: "EMAIL" } : null;
  const domain = normalizeDomain(v);
  return domain ? { value: domain, type: "DOMAIN" } : null;
}

export async function addSuppressionEntry(prisma: PrismaClient, input: { value: string; reason: SuppressionReason; note?: string; adminUserId: string }): Promise<AdminResult> {
  const parsed = parseSuppressionValue(input.value);
  if (!parsed) return { ok: false, message: "Enter an email address (name@company.com) or a domain (company.com)." };
  const existing = await prisma.suppression.findUnique({ where: { value: parsed.value } });
  if (existing) return { ok: true, message: `${parsed.value} was already on the list.` };
  await prisma.$transaction((tx) => addSuppression(tx, { ...parsed, reason: input.reason, note: input.note?.trim() || undefined, actor: userActor(input.adminUserId) }));
  return { ok: true, message: parsed.type === "DOMAIN" ? `Nobody at ${parsed.value} can be enrolled.` : `${parsed.value} can no longer be enrolled.` };
}

export type ImportResult = { added: number; alreadyListed: number; invalid: string[]; tooMany: boolean };

/**
 * Import a CSV with one email or domain per row in its first column (a header
 * row is fine). An optional second column is kept as a note. Rows that are
 * neither an email nor a domain are reported back, not guessed at.
 */
export async function importSuppressionCsv(prisma: PrismaClient, text: string, input: { reason: SuppressionReason; adminUserId: string }): Promise<ImportResult> {
  const rows = parseCsv(text);
  const result: ImportResult = { added: 0, alreadyListed: 0, invalid: [], tooMany: rows.length > IMPORT_MAX_ROWS };
  const seen = new Set<string>();
  const actor = userActor(input.adminUserId);
  for (const [i, row] of rows.slice(0, IMPORT_MAX_ROWS).entries()) {
    const raw = row[0] ?? "";
    if (i === 0 && /^(e-?mail|domain|value|address|email address)$/i.test(raw)) continue; // header
    const parsed = parseSuppressionValue(raw);
    if (!parsed) {
      if (result.invalid.length < 20) result.invalid.push(raw.slice(0, 80));
      continue;
    }
    if (seen.has(parsed.value)) {
      result.alreadyListed += 1;
      continue;
    }
    seen.add(parsed.value);
    const existing = await prisma.suppression.findUnique({ where: { value: parsed.value }, select: { id: true } });
    if (existing) {
      result.alreadyListed += 1;
      continue;
    }
    const note = row[1]?.slice(0, 300) || "CSV import";
    await prisma.$transaction((tx) => addSuppression(tx, { ...parsed, reason: input.reason, note, actor }));
    result.added += 1;
  }
  return result;
}

/**
 * Take an entry off the list. Unsubscribes stay: an opt-out has to be honoured
 * for good, so there is no button that undoes one.
 */
export async function removeSuppression(prisma: PrismaClient, input: { id: string; adminUserId: string }): Promise<AdminResult> {
  const entry = await prisma.suppression.findUnique({ where: { id: input.id } });
  if (!entry) return { ok: true, message: "Already removed." };
  if (entry.reason === "UNSUBSCRIBED") return { ok: false, message: "Unsubscribes can't be removed. An opt-out has to be honoured permanently." };
  await prisma.$transaction(async (tx) => {
    await tx.suppression.delete({ where: { id: entry.id } });
    await audit(tx, { actor: userActor(input.adminUserId), action: "SUPPRESSION_REMOVED", entityType: "Suppression", entityId: entry.id, payload: { value: entry.value, type: entry.type, reason: entry.reason } });
  });
  return { ok: true, message: `${entry.value} removed from the list.` };
}

export type SuppressedInSequence = { prospectId: string; name: string; email: string; sequence: string; matched: string };

/** People who are on the suppression list but still in a running sequence (e.g. a domain was added after they were enrolled). */
export async function suppressedInSequence(prisma: PrismaClient): Promise<SuppressedInSequence[]> {
  return prisma.$queryRaw<SuppressedInSequence[]>`
    SELECT p."id" AS "prospectId",
           trim(concat_ws(' ', p."firstName", coalesce(p."lastName", p."lastNameObfuscated"))) AS "name",
           p."email" AS "email", s."name" AS "sequence", sup."value" AS "matched"
    FROM "Enrollment" e
    JOIN "Prospect" p ON p."id" = e."prospectId"
    JOIN "Sequence" s ON s."id" = e."sequenceId"
    LEFT JOIN "Company" c ON c."id" = p."companyId"
    JOIN "Suppression" sup
      ON sup."value" = p."emailNormalized"
      OR (sup."type" = 'DOMAIN' AND (sup."value" = split_part(p."emailNormalized", '@', 2) OR sup."value" = c."domain"))
    WHERE e."status" IN ('ACTIVE', 'PAUSED', 'PENDING')
    ORDER BY p."firstName"
    LIMIT 100`;
}
