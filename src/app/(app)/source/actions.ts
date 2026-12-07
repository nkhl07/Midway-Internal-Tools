"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { ActionResult } from "@/lib/action-result";
import { plural } from "@/lib/format";
import { runAction } from "@/server/actions";
import { audit, userActor } from "@/server/audit";
import { prisma } from "@/server/db";
import { requestEnrichment } from "@/server/jobs/enrich";
import { enqueue } from "@/server/jobs/queue";
import { PresetFiltersSchema } from "@/server/sourcing/filters";

const csv = (v: FormDataEntryValue | null): string[] =>
  String(v ?? "")
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
const optionalInt = (v: FormDataEntryValue | null): number | null => {
  const s = String(v ?? "").replace(/[,$\s]/g, "");
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? Math.round(n) : NaN;
};

/** Step 1: count what a preset matches. Costs 1 Apollo credit. */
export async function previewSearchAction(_prev: ActionResult | null, form: FormData): Promise<ActionResult> {
  return runAction("source.preview", {}, async (user) => {
    const parsed = z
      .object({ presetId: z.string().min(1), targetCount: z.coerce.number().int().min(1).max(5000) })
      .safeParse({ presetId: form.get("presetId"), targetCount: form.get("targetCount") });
    if (!parsed.success) return { ok: false, message: "Pick a preset and a target between 1 and 5,000." };
    const preset = await prisma.searchPreset.findFirst({ where: { id: parsed.data.presetId, active: true } });
    if (!preset) return { ok: false, message: "That preset no longer exists." };

    const run = await prisma.searchRun.create({
      data: { presetId: preset.id, startedById: user.id, targetCount: parsed.data.targetCount, filters: preset.filters ?? {}, status: "PREVIEWING" },
    });
    await enqueue("source.preview", { searchRunId: run.id });
    revalidatePath("/source");
    return { ok: true, message: "Counting matches in Apollo…" };
  });
}

/** Step 2: run a previewed search. */
export async function startRunAction(runId: string): Promise<ActionResult> {
  return runAction("source.start", {}, async (user) => {
    const moved = await prisma.searchRun.updateMany({ where: { id: runId, status: "PREVIEWED" }, data: { status: "QUEUED" } });
    if (moved.count === 0) return { ok: false, message: "This search was already started or discarded." };
    await audit(prisma, { actor: userActor(user.id), action: "SEARCH_RUN_STARTED", entityType: "SearchRun", entityId: runId });
    await enqueue("source.run", { searchRunId: runId });
    revalidatePath("/source");
    return { ok: true, message: "Search started." };
  });
}

export async function cancelRunAction(runId: string): Promise<ActionResult> {
  return runAction("source.cancel", {}, async (user) => {
    const moved = await prisma.searchRun.updateMany({
      where: { id: runId, status: { in: ["PREVIEWING", "PREVIEWED", "QUEUED", "RUNNING"] } },
      data: { status: "CANCELLED", finishedAt: new Date() },
    });
    if (moved.count === 0) return { ok: false, message: "This search has already finished." };
    await audit(prisma, { actor: userActor(user.id), action: "SEARCH_RUN_CANCELLED", entityType: "SearchRun", entityId: runId });
    revalidatePath("/source");
    return { ok: true, message: "Search cancelled. Prospects already saved are kept." };
  });
}

/** Reveal business emails for a run's SOURCED prospects. The caller has seen and confirmed the credit estimate. */
export async function enrichRunAction(runId: string, count: number): Promise<ActionResult> {
  return runAction("source.enrich", {}, async (user) => {
    if (!Number.isInteger(count) || count < 1 || count > 2000) return { ok: false, message: "Choose between 1 and 2,000 prospects." };
    const ids = await requestEnrichment(prisma, { userId: user.id, searchRunId: runId, limit: count });
    if (ids.length === 0) return { ok: false, message: "Nothing left to enrich in this search." };
    await enqueue("enrich.batch", { prospectIds: ids, userId: user.id, searchRunId: runId });
    revalidatePath("/source");
    return { ok: true, message: `Enriching ${plural(ids.length, "prospect")} (up to ${plural(ids.length, "credit")}).` };
  });
}

export async function savePresetAction(_prev: ActionResult | null, form: FormData): Promise<ActionResult> {
  return runAction("source.preset.save", {}, async (user) => {
    const name = String(form.get("name") ?? "").trim();
    const sizeBucket = form.get("sizeBucket");
    if (name.length < 3 || name.length > 80) return { ok: false, message: "Give the preset a name (3 to 80 characters)." };
    if (sizeBucket !== "SMALL" && sizeBucket !== "LARGE") return { ok: false, message: "Choose a company size." };
    const filters = PresetFiltersSchema.safeParse({
      keywordTags: csv(form.get("keywordTags")),
      excludeKeywordTags: csv(form.get("excludeKeywordTags")),
      industries: csv(form.get("industries")),
      locations: csv(form.get("locations")),
      personTitles: csv(form.get("personTitles")),
      foundedYearMin: optionalInt(form.get("foundedYearMin")),
      totalFundingMin: optionalInt(form.get("totalFundingMin")),
      totalFundingMax: optionalInt(form.get("totalFundingMax")),
      latestFundingAfter: String(form.get("latestFundingAfter") ?? "").trim() || null,
    });
    if (!filters.success) {
      const first = filters.error.issues[0];
      return { ok: false, message: `Check "${first?.path.join(".") ?? "filters"}": ${first?.message ?? "invalid value"}.` };
    }
    if (await prisma.searchPreset.findUnique({ where: { name } })) return { ok: false, message: "A preset with that name already exists." };
    const preset = await prisma.searchPreset.create({ data: { name, sizeBucket, filters: filters.data } });
    await audit(prisma, { actor: userActor(user.id), action: "PRESET_CHANGED", entityType: "SearchPreset", entityId: preset.id, payload: { change: "created", name } });
    revalidatePath("/source");
    return { ok: true, message: `Saved "${name}".` };
  });
}

export async function archivePresetAction(presetId: string): Promise<ActionResult> {
  return runAction("source.preset.archive", {}, async (user) => {
    const preset = await prisma.searchPreset.findUnique({ where: { id: presetId } });
    if (!preset) return { ok: false, message: "That preset no longer exists." };
    // Runs keep pointing at the preset, so it is hidden rather than deleted. The name is freed for reuse.
    await prisma.searchPreset.update({ where: { id: presetId }, data: { active: false, name: `${preset.name} (removed ${new Date().toISOString().slice(0, 10)} ${presetId.slice(-4)})` } });
    await audit(prisma, { actor: userActor(user.id), action: "PRESET_CHANGED", entityType: "SearchPreset", entityId: presetId, payload: { change: "removed", name: preset.name } });
    revalidatePath("/source");
    return { ok: true, message: `Removed "${preset.name}".` };
  });
}
