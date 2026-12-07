/** Filters shared by the admin tables and their CSV exports. */
import { STAGE_LABEL } from "@/lib/stages";
import type { Prisma } from "@/server/db";
import type { SearchParams } from "@/server/pipeline/query";

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? (v[0] ?? "") : (v ?? "")).trim();

export const SUPPRESSION_REASON_LABEL = {
  UNSUBSCRIBED: "Unsubscribed",
  BOUNCED: "Bounced",
  NOT_INTERESTED: "Not interested",
  EXISTING_CLIENT: "Existing client",
  MANUAL: "Added by hand",
} as const;

export function suppressionWhere(sp: SearchParams): Prisma.SuppressionWhereInput {
  const q = one(sp.q).slice(0, 100);
  const reason = one(sp.reason);
  return {
    ...(q ? { value: { contains: q.toLowerCase() } } : {}),
    ...(reason in SUPPRESSION_REASON_LABEL ? { reason: reason as keyof typeof SUPPRESSION_REASON_LABEL } : {}),
  };
}

export function auditWhere(sp: SearchParams): Prisma.AuditEventWhereInput {
  const action = one(sp.action);
  const actor = one(sp.actor);
  const entity = one(sp.entity).slice(0, 64);
  return {
    ...(/^[A-Z_]{3,40}$/.test(action) ? { action } : {}),
    ...(actor === "system" ? { actorType: "SYSTEM" as const } : actor ? { actorUserId: actor } : {}),
    ...(entity ? { entityId: entity } : {}),
  };
}

export const auditPayloadText = (payload: unknown): string => (payload === null || payload === undefined ? "" : JSON.stringify(payload));

const words = (key: string) => key.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll("_", " ").toLowerCase();
const STAGES = STAGE_LABEL as Record<string, string>;

/** The same payload as a line a person can read: "from: Proposal sent · to: Won · reason: set by hand". */
export function auditDetails(payload: unknown): string {
  if (payload === null || payload === undefined) return "";
  if (typeof payload !== "object" || Array.isArray(payload)) return typeof payload === "string" ? payload : JSON.stringify(payload);
  return Object.entries(payload)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${words(k)}: ${typeof v === "string" ? (STAGES[v] ?? v) : typeof v === "boolean" ? (v ? "yes" : "no") : typeof v === "number" ? v : JSON.stringify(v)}`)
    .join(" · ");
}
