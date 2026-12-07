/**
 * Admin-editable rules. Stored as one JSON document in AppSetting (key "rules"),
 * validated on every read and write. Missing keys fall back to the defaults below,
 * so adding a setting never needs a data migration.
 */
import { z } from "zod";
import { SENIORITIES } from "@/server/apollo/client";
import type { Db } from "@/server/db";

const RangeSchema = z
  .object({ min: z.number().int().min(1), max: z.number().int().min(1) })
  .refine((r) => r.min <= r.max, "min must not exceed max");

const SenioritySchema = z.enum(SENIORITIES);

export const RulesSchema = z.object({
  sizeBuckets: z
    .object({ SMALL: RangeSchema, LARGE: RangeSchema })
    .refine((b) => b.SMALL.max < b.LARGE.min, "SMALL must end before LARGE begins"),
  /** Seniorities we are allowed to contact, per bucket. */
  seniorities: z.object({
    SMALL: z.array(SenioritySchema).min(1),
    LARGE: z.array(SenioritySchema).min(1),
  }),
  /** Prospects per company that may be claimed or in a sequence at the same time. */
  maxActiveProspectsPerCompany: z.number().int().min(1).max(20),
  /** How many people to pull per company when sourcing. */
  prospectsPerCompanyWhenSourcing: z.number().int().min(1).max(25),
  /** First sender to enroll at a company owns it; others are blocked until an admin reassigns. */
  enforceCompanyOwnership: z.boolean(),
  /** Only enroll addresses Apollo marks "verified". */
  requireVerifiedEmail: z.boolean(),
  /** Dashboard warning threshold, as a fraction (0.03 = 3%). */
  bounceRateWarning: z.number().min(0).max(1),
  /** Sequence template checklist (CAN-SPAM). Ticked by an admin; shown as a warning until complete. */
  compliance: z.object({
    realSenderIdentity: z.boolean(),
    physicalMailingAddress: z.boolean(),
    workingOptOutLine: z.boolean(),
    mailingAddress: z.string().max(300),
  }),
});
export type Rules = z.infer<typeof RulesSchema>;

export const DEFAULT_RULES: Rules = {
  sizeBuckets: { SMALL: { min: 11, max: 200 }, LARGE: { min: 201, max: 2000 } },
  seniorities: {
    SMALL: ["vp", "c_suite", "founder", "owner", "partner"],
    LARGE: ["director", "head", "vp", "c_suite", "founder", "owner", "partner"],
  },
  maxActiveProspectsPerCompany: 2,
  prospectsPerCompanyWhenSourcing: 3,
  enforceCompanyOwnership: true,
  requireVerifiedEmail: true,
  bounceRateWarning: 0.03,
  compliance: {
    realSenderIdentity: false,
    physicalMailingAddress: false,
    workingOptOutLine: false,
    mailingAddress: "",
  },
};

const RULES_KEY = "rules";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Stored value over defaults, one level deep per section. */
function mergeWithDefaults(stored: unknown): unknown {
  if (!isRecord(stored)) return DEFAULT_RULES;
  const out: Record<string, unknown> = { ...DEFAULT_RULES };
  for (const [key, value] of Object.entries(stored)) {
    const base = (DEFAULT_RULES as Record<string, unknown>)[key];
    out[key] = isRecord(base) && isRecord(value) ? { ...base, ...value } : value;
  }
  return out;
}

export async function getRules(db: Db): Promise<Rules> {
  const row = await db.appSetting.findUnique({ where: { key: RULES_KEY } });
  const parsed = RulesSchema.safeParse(mergeWithDefaults(row?.value));
  // A stored document that no longer validates must not take the app down or
  // silently loosen a rule: fall back to the safe defaults.
  return parsed.success ? parsed.data : DEFAULT_RULES;
}

/** Validates and stores. The caller writes the AuditEvent in the same transaction. */
export async function saveRules(db: Db, rules: unknown, updatedById: string | null): Promise<Rules> {
  const parsed = RulesSchema.parse(rules);
  await db.appSetting.upsert({
    where: { key: RULES_KEY },
    create: { key: RULES_KEY, value: parsed, updatedById },
    update: { value: parsed, updatedById },
  });
  return parsed;
}

/** Which bucket a headcount falls in, or null if it is outside both. */
export function bucketForEmployeeCount(rules: Rules, employees: number | null | undefined): "SMALL" | "LARGE" | null {
  if (employees === null || employees === undefined) return null;
  if (employees >= rules.sizeBuckets.SMALL.min && employees <= rules.sizeBuckets.SMALL.max) return "SMALL";
  if (employees >= rules.sizeBuckets.LARGE.min && employees <= rules.sizeBuckets.LARGE.max) return "LARGE";
  return null;
}
