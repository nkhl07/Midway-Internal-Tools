"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionResult } from "@/lib/action-result";
import { plural } from "@/lib/format";
import { runAction } from "@/server/actions";
import { addMember, mapMailbox, updateMailbox, updateMember } from "@/server/admin/members";
import { reassignCompany, resolveConflict, setCompanyDoNotContact, updateRules } from "@/server/admin/rules";
import { addSuppressionEntry, ADMIN_REASONS, importSuppressionCsv, removeSuppression } from "@/server/admin/suppression";
import { SENIORITIES } from "@/server/apollo/client";
import { prisma } from "@/server/db";
import { purgeDryRunEnrollments } from "@/server/dedup/enroll";

const admin = { admin: true } as const;
const done = (result: ActionResult): ActionResult => {
  revalidatePath("/admin");
  return result;
};
const text = (form: FormData, name: string): string => String(form.get(name) ?? "").trim();

// ── Members and mailboxes ────────────────────────────────────────────────────

export async function addMemberAction(_prev: ActionResult | null, form: FormData): Promise<ActionResult> {
  return runAction("admin.addMember", admin, async (user) => {
    const role = text(form, "role") === "ADMIN" ? "ADMIN" : "SENDER";
    return done(await addMember(prisma, { name: text(form, "name"), email: text(form, "email"), role, adminUserId: user.id }));
  });
}

export async function updateMemberAction(userId: string, field: "role" | "active" | "apolloUserId", value: string): Promise<ActionResult> {
  return runAction("admin.updateMember", admin, async (user) => {
    if (field === "role") {
      if (value !== "ADMIN" && value !== "SENDER") return { ok: false, message: "Pick Admin or Sender." };
      return done(await updateMember(prisma, { userId, role: value, adminUserId: user.id }));
    }
    if (field === "active") return done(await updateMember(prisma, { userId, active: value === "true", adminUserId: user.id }));
    return done(await updateMember(prisma, { userId, apolloUserId: value || null, adminUserId: user.id }));
  });
}

export async function mapMailboxAction(apolloEmailAccountId: string, userId: string): Promise<ActionResult> {
  return runAction("admin.mapMailbox", admin, async (user) => done(await mapMailbox(prisma, { apolloEmailAccountId, userId, adminUserId: user.id })));
}

export async function setMailboxCapAction(mailboxId: string, cap: number): Promise<ActionResult> {
  return runAction("admin.mailboxCap", admin, async (user) => done(await updateMailbox(prisma, { mailboxId, dailyNewContactCap: cap, adminUserId: user.id })));
}

export async function setMailboxActiveAction(mailboxId: string, active: boolean): Promise<ActionResult> {
  return runAction("admin.mailboxActive", admin, async (user) => done(await updateMailbox(prisma, { mailboxId, active, adminUserId: user.id })));
}

// ── Suppression list ─────────────────────────────────────────────────────────

const Reason = z.enum(ADMIN_REASONS as [string, ...string[]]);
type AdminReason = "MANUAL" | "EXISTING_CLIENT" | "NOT_INTERESTED" | "UNSUBSCRIBED";

export async function addSuppressionAction(_prev: ActionResult | null, form: FormData): Promise<ActionResult> {
  return runAction("admin.addSuppression", admin, async (user) => {
    const reason = Reason.safeParse(text(form, "reason"));
    if (!reason.success) return { ok: false, message: "Pick a reason." };
    return done(await addSuppressionEntry(prisma, { value: text(form, "value"), reason: reason.data as AdminReason, note: text(form, "note").slice(0, 300), adminUserId: user.id }));
  });
}

const MAX_IMPORT_BYTES = 900_000;

export async function importSuppressionAction(_prev: ActionResult | null, form: FormData): Promise<ActionResult> {
  return runAction("admin.importSuppression", admin, async (user) => {
    const reason = Reason.safeParse(text(form, "reason"));
    if (!reason.success) return { ok: false, message: "Pick a reason." };
    const file = form.get("file");
    const pasted = text(form, "pasted");
    let csv = pasted;
    if (file instanceof File && file.size > 0) {
      if (file.size > MAX_IMPORT_BYTES) return { ok: false, message: "That file is too large. Split it into files under 900 KB." };
      csv = await file.text();
    }
    if (!csv) return { ok: false, message: "Choose a CSV file or paste a list first." };
    const r = await importSuppressionCsv(prisma, csv, { reason: reason.data as AdminReason, adminUserId: user.id });
    const parts = [`Added ${plural(r.added, "entry", "entries")}.`];
    if (r.alreadyListed) parts.push(`${r.alreadyListed} already on the list.`);
    if (r.tooMany) parts.push("Only the first 10,000 rows were read.");
    if (r.invalid.length) {
      return done({ ok: r.added > 0, message: `${parts.join(" ")} ${plural(r.invalid.length, "row")} could not be read as an email or domain: ${r.invalid.slice(0, 5).join(", ")}${r.invalid.length > 5 ? "…" : ""}` });
    }
    return done({ ok: true, message: parts.join(" ") });
  });
}

export async function removeSuppressionAction(id: string): Promise<ActionResult> {
  return runAction("admin.removeSuppression", admin, async (user) => done(await removeSuppression(prisma, { id, adminUserId: user.id })));
}

// ── Rules, companies, compliance ─────────────────────────────────────────────

const int = (form: FormData, name: string): number => Number(text(form, name).replace(/,/g, ""));
const seniorities = (form: FormData, name: string) => form.getAll(name).map(String).filter((s): s is (typeof SENIORITIES)[number] => (SENIORITIES as readonly string[]).includes(s));

export async function saveRulesAction(_prev: ActionResult | null, form: FormData): Promise<ActionResult> {
  return runAction("admin.saveRules", admin, async (user) => {
    const numbers = [int(form, "smallMin"), int(form, "smallMax"), int(form, "largeMin"), int(form, "largeMax"), int(form, "maxPerCompany"), int(form, "sourcePerCompany"), Number(text(form, "bounceWarning"))];
    if (numbers.some((n) => !Number.isFinite(n))) return { ok: false, message: "Fill in every number." };
    return done(
      await updateRules(
        prisma,
        {
          sizeBuckets: { SMALL: { min: int(form, "smallMin"), max: int(form, "smallMax") }, LARGE: { min: int(form, "largeMin"), max: int(form, "largeMax") } },
          seniorities: { SMALL: seniorities(form, "senioritySmall"), LARGE: seniorities(form, "seniorityLarge") },
          maxActiveProspectsPerCompany: int(form, "maxPerCompany"),
          prospectsPerCompanyWhenSourcing: int(form, "sourcePerCompany"),
          enforceCompanyOwnership: form.get("enforceOwnership") === "on",
          requireVerifiedEmail: form.get("requireVerified") === "on",
          bounceRateWarning: Number(text(form, "bounceWarning")) / 100,
        },
        user.id,
      ),
    );
  });
}

export async function saveComplianceAction(_prev: ActionResult | null, form: FormData): Promise<ActionResult> {
  return runAction("admin.saveCompliance", admin, async (user) => {
    const r = await updateRules(
      prisma,
      {
        compliance: {
          realSenderIdentity: form.get("realSenderIdentity") === "on",
          physicalMailingAddress: form.get("physicalMailingAddress") === "on",
          workingOptOutLine: form.get("workingOptOutLine") === "on",
          mailingAddress: text(form, "mailingAddress").slice(0, 300),
        },
      },
      user.id,
    );
    revalidatePath("/", "layout");
    return r.ok ? { ok: true, message: "Checklist saved." } : r;
  });
}

export async function reassignCompanyAction(companyId: string, ownerUserId: string): Promise<ActionResult> {
  return runAction("admin.reassignCompany", admin, async (user) => done(await reassignCompany(prisma, { companyId, ownerUserId: ownerUserId || null, adminUserId: user.id })));
}

export async function setCompanyDncAction(companyId: string, doNotContact: boolean): Promise<ActionResult> {
  return runAction("admin.companyDnc", admin, async (user) => done(await setCompanyDoNotContact(prisma, { companyId, doNotContact, adminUserId: user.id })));
}

// ── Conflicts and clean-up ───────────────────────────────────────────────────

export async function resolveConflictAction(_prev: ActionResult | null, form: FormData): Promise<ActionResult> {
  return runAction("admin.resolveConflict", admin, async (user) => {
    const r = await resolveConflict(prisma, { conflictId: text(form, "conflictId"), resolution: text(form, "resolution"), adminUserId: user.id });
    revalidatePath("/", "layout"); // the banner counts open conflicts
    return r;
  });
}

export async function purgeDryRunAction(): Promise<ActionResult> {
  return runAction("admin.purgeDryRun", admin, async (user) => {
    const n = await purgeDryRunEnrollments(prisma, { adminUserId: user.id });
    revalidatePath("/", "layout");
    return { ok: true, message: n === 0 ? "No dry-run enrollments to discard." : `Discarded ${plural(n, "dry-run enrollment")}. Those prospects are ready to claim again.` };
  });
}
