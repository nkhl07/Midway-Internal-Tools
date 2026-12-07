/** Admin changes to the company rules, company ownership and conflicts. All audited. */
import type { PrismaClient } from "@/generated/prisma/client";
import { audit, userActor } from "@/server/audit";
import type { Prisma } from "@/server/db";
import { getRules, RulesSchema, saveRules, type Rules } from "@/server/settings";
import type { AdminResult } from "./members";

/** A partial update: only the sections given are replaced. */
export type RulesPatch = { [K in keyof Rules]?: Rules[K] extends object ? Partial<Rules[K]> : Rules[K] };

const FRIENDLY: Record<string, string> = {
  "sizeBuckets.SMALL": "Smaller startups: the minimum can't be above the maximum.",
  "sizeBuckets.LARGE": "Larger startups: the minimum can't be above the maximum.",
  sizeBuckets: "The smaller-startup range has to end before the larger-startup range begins.",
  "seniorities.SMALL": "Pick at least one seniority for smaller startups.",
  "seniorities.LARGE": "Pick at least one seniority for larger startups.",
  maxActiveProspectsPerCompany: "Prospects per company must be between 1 and 20.",
  prospectsPerCompanyWhenSourcing: "People sourced per company must be between 1 and 25.",
  bounceRateWarning: "The bounce warning must be between 0% and 100%.",
};

export async function updateRules(prisma: PrismaClient, patch: RulesPatch, adminUserId: string): Promise<AdminResult> {
  return prisma.$transaction(async (tx) => {
    const before = await getRules(tx);
    const merged: Record<string, unknown> = { ...before };
    for (const [key, value] of Object.entries(patch)) {
      const base = (before as Record<string, unknown>)[key];
      merged[key] = typeof base === "object" && base !== null && !Array.isArray(base) && typeof value === "object" && value !== null ? { ...base, ...value } : value;
    }
    const parsed = RulesSchema.safeParse(merged);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const path = issue?.path.join(".") ?? "";
      const key = Object.keys(FRIENDLY).find((k) => path === k || path.startsWith(`${k}.`));
      return { ok: false as const, message: (key && FRIENDLY[key]) || "Those values aren't valid. Check the numbers and try again." };
    }
    const changed: Record<string, { from: unknown; to: unknown }> = {};
    for (const key of Object.keys(parsed.data) as (keyof Rules)[]) {
      if (JSON.stringify(before[key]) !== JSON.stringify(parsed.data[key])) changed[key] = { from: before[key], to: parsed.data[key] };
    }
    if (Object.keys(changed).length === 0) return { ok: true as const, message: "Nothing to change." };
    await saveRules(tx, parsed.data, adminUserId);
    await audit(tx, { actor: userActor(adminUserId), action: "SETTING_CHANGED", entityType: "AppSetting", entityId: "rules", payload: changed as Prisma.InputJsonValue });
    return { ok: true as const, message: "Saved. The new rules apply to the next claim and enrollment." };
  });
}

/** Give a company to another sender, or free it (ownerUserId null) so the next sender to enroll owns it. */
export async function reassignCompany(prisma: PrismaClient, input: { companyId: string; ownerUserId: string | null; adminUserId: string }): Promise<AdminResult> {
  return prisma.$transaction(async (tx) => {
    const company = await tx.company.findUnique({ where: { id: input.companyId } });
    if (!company) return { ok: false as const, message: "That company no longer exists." };
    const owner = input.ownerUserId ? await tx.user.findUnique({ where: { id: input.ownerUserId } }) : null;
    if (input.ownerUserId && (!owner || !owner.active)) return { ok: false as const, message: "Pick an active member." };
    if (company.ownerUserId === (owner?.id ?? null)) return { ok: true as const, message: "Nothing to change." };
    await tx.company.update({ where: { id: company.id }, data: { ownerUserId: owner?.id ?? null, ownedAt: owner ? new Date() : null } });
    await audit(tx, { actor: userActor(input.adminUserId), action: "COMPANY_OWNER_SET", entityType: "Company", entityId: company.id, payload: { ownerUserId: owner?.id ?? null, previousOwner: company.ownerUserId, via: "admin reassignment" } });
    return { ok: true as const, message: owner ? `${company.name} now belongs to ${owner.name}.` : `${company.name} is free: the next sender to enroll someone there will own it.` };
  });
}

export async function setCompanyDoNotContact(prisma: PrismaClient, input: { companyId: string; doNotContact: boolean; adminUserId: string }): Promise<AdminResult> {
  return prisma.$transaction(async (tx) => {
    const company = await tx.company.findUnique({ where: { id: input.companyId } });
    if (!company) return { ok: false as const, message: "That company no longer exists." };
    if (company.doNotContact === input.doNotContact) return { ok: true as const, message: "Nothing to change." };
    await tx.company.update({ where: { id: company.id }, data: { doNotContact: input.doNotContact } });
    await audit(tx, { actor: userActor(input.adminUserId), action: "COMPANY_DNC_CHANGED", entityType: "Company", entityId: company.id, payload: { doNotContact: input.doNotContact } });
    return { ok: true as const, message: input.doNotContact ? `Nobody at ${company.name} can be claimed or enrolled.` : `${company.name} can be contacted again.` };
  });
}

export async function resolveConflict(prisma: PrismaClient, input: { conflictId: string; resolution: string; adminUserId: string }): Promise<AdminResult> {
  const resolution = input.resolution.trim().slice(0, 500);
  if (!resolution) return { ok: false, message: "Say what was done about it, so the next admin knows." };
  return prisma.$transaction(async (tx) => {
    const updated = await tx.conflict.updateMany({ where: { id: input.conflictId, resolved: false }, data: { resolved: true, resolvedById: input.adminUserId, resolvedAt: new Date(), resolution } });
    if (updated.count === 0) return { ok: false as const, message: "That conflict was already resolved." };
    await audit(tx, { actor: userActor(input.adminUserId), action: "CONFLICT_RESOLVED", entityType: "Conflict", entityId: input.conflictId, payload: { resolution } });
    return { ok: true as const, message: "Marked as resolved." };
  });
}
