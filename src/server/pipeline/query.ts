/**
 * Filters shared by the pipeline board, the pipeline table and its CSV export,
 * so all three always show the same set of prospects.
 */
import { STAGE_ORDER, type Stage } from "@/lib/stages";
import type { Prisma } from "@/server/db";

export type SearchParams = Record<string, string | string[] | undefined>;

export type ProspectFilters = {
  q: string;
  /** "" = anyone, "me", "none" = unowned, or a user id. */
  owner: string;
  sequenceId: string;
  size: "" | "SMALL" | "LARGE";
  stages: Stage[];
};

const one = (v: string | string[] | undefined): string => (Array.isArray(v) ? (v[0] ?? "") : (v ?? "")).trim();

export function parseProspectFilters(sp: SearchParams): ProspectFilters {
  const size = one(sp.size);
  const stages = one(sp.stage)
    .split(",")
    .filter((s): s is Stage => (STAGE_ORDER as readonly string[]).includes(s));
  return { q: one(sp.q).slice(0, 100), owner: one(sp.owner), sequenceId: one(sp.sequence), size: size === "SMALL" || size === "LARGE" ? size : "", stages };
}

export function prospectWhere(f: ProspectFilters, currentUserId: string, opts: { ignoreStage?: boolean } = {}): Prisma.ProspectWhereInput {
  const and: Prisma.ProspectWhereInput[] = [];
  if (f.q) {
    const contains = { contains: f.q, mode: "insensitive" as const };
    and.push({ OR: [{ firstName: contains }, { lastName: contains }, { email: contains }, { title: contains }, { company: { name: contains } }, { company: { domain: contains } }] });
  }
  if (f.owner === "me") and.push({ ownerUserId: currentUserId });
  else if (f.owner === "none") and.push({ ownerUserId: null });
  else if (f.owner) and.push({ ownerUserId: f.owner });
  if (f.sequenceId) and.push({ OR: [{ enrollment: { sequenceId: f.sequenceId } }, { claimSequenceId: f.sequenceId }] });
  if (f.size) and.push({ company: { sizeBucket: f.size } });
  if (!opts.ignoreStage && f.stages.length > 0) and.push({ stage: { in: f.stages } });
  return and.length ? { AND: and } : {};
}

export const PROSPECT_SORTS = {
  name: (dir) => [{ firstName: dir }, { lastName: dir }, { id: "asc" }],
  company: (dir) => [{ company: { name: dir } }, { id: "asc" }],
  stage: (dir) => [{ stage: dir }, { stageChangedAt: "desc" }, { id: "asc" }],
  owner: (dir) => [{ owner: { name: dir } }, { id: "asc" }],
  changed: (dir) => [{ stageChangedAt: dir }, { id: "asc" }],
  added: (dir) => [{ createdAt: dir }, { id: "asc" }],
} satisfies Record<string, (dir: "asc" | "desc") => Prisma.ProspectOrderByWithRelationInput[]>;
export type ProspectSort = keyof typeof PROSPECT_SORTS;

export function parseSort<K extends string>(sp: SearchParams, allowed: readonly K[], fallback: { id: K; desc: boolean }): { id: K; desc: boolean } {
  const id = one(sp.sort) as K;
  if (!allowed.includes(id)) return fallback;
  return { id, desc: one(sp.dir) === "desc" };
}

export function parsePage(sp: SearchParams): number {
  const n = Number.parseInt(one(sp.page), 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 10_000) : 1;
}

/** The same URL with some parameters changed (empty string or null removes one). */
export function withParams(sp: SearchParams, changes: Record<string, string | number | null>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(sp)) {
    const value = one(v);
    if (value) q.set(k, value);
  }
  for (const [k, v] of Object.entries(changes)) {
    if (v === null || v === "") q.delete(k);
    else q.set(k, String(v));
  }
  const s = q.toString();
  return s ? `?${s}` : "";
}

export const fullName = (p: { firstName: string | null; lastName: string | null; lastNameObfuscated?: string | null }): string =>
  [p.firstName, p.lastName ?? p.lastNameObfuscated].filter(Boolean).join(" ") || "Unknown";
