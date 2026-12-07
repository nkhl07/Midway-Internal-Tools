/**
 * Sourcing jobs. Company-first, because People Search does not say which company
 * a person belongs to (docs/apollo-notes.md section 4):
 *
 *   Company Search (1 credit / page of 100)  ->  People Search per company (free)
 *   ->  upsert Company, insert Prospect at SOURCED
 *
 * Anyone already in the database is skipped; so is every company on the
 * suppression list or marked do-not-contact. Enrichment is a separate, confirmed step.
 */
import type { Company, PrismaClient, SearchRun } from "@/generated/prisma/client";
import { CREDIT_COST, type ApolloClient } from "@/server/apollo/client";
import type { ApolloOrganization } from "@/server/apollo/schemas";
import { audit, userActor } from "@/server/audit";
import { isUniqueViolation } from "@/server/db";
import { normalizeDomain } from "@/server/dedup/normalize";
import { log } from "@/server/log";
import { getRules, type Rules } from "@/server/settings";
import { companySearchParams, parsePresetFilters, passesPostFilter, peopleSearchParams, type PresetFilters } from "@/server/sourcing/filters";

const COMPANY_PAGE_SIZE = 100;
/** Apollo's display limit: 500 pages of 100. */
const MAX_COMPANY_PAGES = 500;

type Deps = { prisma: PrismaClient; apollo: ApolloClient };
type Position = { page: number; index: number };

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function recordCredits(prisma: PrismaClient, run: SearchRun, credits: number): Promise<void> {
  await prisma.$transaction([
    prisma.creditLedger.create({ data: { action: "COMPANY_SEARCH", creditsUsed: credits, searchRunId: run.id, userId: run.startedById } }),
    prisma.searchRun.update({ where: { id: run.id }, data: { creditsUsed: { increment: credits } } }),
  ]);
}

/**
 * Count the companies a preset matches. One Company Search call (1 credit).
 * PREVIEWING -> PREVIEWED with previewTotal set.
 */
export async function previewSearch({ prisma, apollo }: Deps, data: { searchRunId: string }): Promise<void> {
  const run = await prisma.searchRun.findUnique({ where: { id: data.searchRunId }, include: { preset: true } });
  if (!run || run.status !== "PREVIEWING") return;
  try {
    const rules = await getRules(prisma);
    const filters = parsePresetFilters(run.filters);
    const res = await apollo.searchCompanies(companySearchParams(filters, run.preset.sizeBucket, rules, { page: 1, per_page: 1 }));
    await recordCredits(prisma, run, CREDIT_COST.searchCompanies);
    await prisma.searchRun.updateMany({
      where: { id: run.id, status: "PREVIEWING" },
      data: { status: "PREVIEWED", previewTotal: res.pagination?.total_entries ?? 0, error: null },
    });
  } catch (err) {
    await prisma.searchRun.updateMany({ where: { id: run.id, status: "PREVIEWING" }, data: { status: "FAILED", error: errorText(err).slice(0, 500), finishedAt: new Date() } });
    throw err;
  }
}

/** Find our Company row for an Apollo organization, creating it if needed. */
async function upsertCompany(prisma: PrismaClient, org: ApolloOrganization, bucket: "SMALL" | "LARGE"): Promise<Company> {
  const domain = normalizeDomain(org.primary_domain ?? org.website_url ?? null);
  const find = async () =>
    (await prisma.company.findUnique({ where: { apolloOrgId: org.id } })) ?? (domain ? await prisma.company.findUnique({ where: { domain } }) : null);

  const existing = await find();
  if (existing) {
    // Fill gaps only; never overwrite what enrichment or an admin has set.
    if (!existing.apolloOrgId) {
      try {
        return await prisma.company.update({ where: { id: existing.id }, data: { apolloOrgId: org.id } });
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
      }
    }
    return existing;
  }
  try {
    return await prisma.company.create({
      data: {
        apolloOrgId: org.id,
        name: org.name ?? domain ?? "Unknown company",
        domain,
        employeeCount: typeof org.estimated_num_employees === "number" ? org.estimated_num_employees : null,
        sizeBucket: bucket,
        industry: org.industry ?? null,
        fundingStage: org.latest_funding_stage ?? null,
        foundedYear: typeof org.founded_year === "number" ? org.founded_year : null,
        raw: org as object,
      },
    });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    const again = await find(); // created by a concurrent run
    if (!again) throw err;
    return again;
  }
}

async function isCancelled(prisma: PrismaClient, runId: string): Promise<boolean> {
  const row = await prisma.searchRun.findUnique({ where: { id: runId }, select: { status: true } });
  return row?.status !== "RUNNING";
}

/**
 * Run a search until `targetCount` new prospects are saved or the results run out.
 * Safe to re-run after a crash: it resumes from the saved position, and people
 * already saved are skipped by the unique index on apolloPersonId.
 */
export async function runSearch({ prisma, apollo }: Deps, data: { searchRunId: string }): Promise<void> {
  const started = await prisma.searchRun.updateMany({
    where: { id: data.searchRunId, status: { in: ["QUEUED", "RUNNING"] } },
    data: { status: "RUNNING", startedAt: new Date(), error: null },
  });
  if (started.count === 0) return;
  const run = await prisma.searchRun.findUniqueOrThrow({ where: { id: data.searchRunId }, include: { preset: true } });
  const rules: Rules = await getRules(prisma);
  const filters: PresetFilters = parsePresetFilters(run.filters);
  const bucket = run.preset.sizeBucket;
  const perCompany = rules.prospectsPerCompanyWhenSourcing;

  const pos: Position = { page: 1, index: 0, ...((run.position as Partial<Position> | null) ?? {}) };
  let added = run.prospectsAdded;
  let companiesFound = run.companiesFound;
  let skippedExisting = run.skippedExisting;
  let skippedSuppressed = run.skippedSuppressed;

  const save = (extra: object = {}) =>
    prisma.searchRun.update({
      where: { id: run.id },
      data: { prospectsAdded: added, companiesFound, skippedExisting, skippedSuppressed, position: pos, ...extra },
    });

  try {
    const suppressedDomains = new Set(
      (await prisma.suppression.findMany({ where: { type: "DOMAIN" }, select: { value: true } })).map((s) => s.value),
    );

    pages: while (added < run.targetCount && pos.page <= MAX_COMPANY_PAGES) {
      const res = await apollo.searchCompanies(companySearchParams(filters, bucket, rules, { page: pos.page, per_page: COMPANY_PAGE_SIZE }));
      await recordCredits(prisma, run, CREDIT_COST.searchCompanies);
      const orgs = res.organizations ?? [];
      if (orgs.length === 0) break;

      for (let i = pos.index; i < orgs.length; i++) {
        if (added >= run.targetCount) break pages;
        const org = orgs[i]!;
        pos.index = i + 1;
        if (!passesPostFilter(filters, org)) continue;
        companiesFound += 1;

        const domain = normalizeDomain(org.primary_domain ?? org.website_url ?? null);
        if (domain && suppressedDomains.has(domain)) {
          skippedSuppressed += 1;
          continue;
        }
        const company = await upsertCompany(prisma, org, bucket);
        if (company.doNotContact) {
          skippedSuppressed += 1;
          continue;
        }
        const have = await prisma.prospect.count({ where: { companyId: company.id } });
        const room = Math.min(perCompany - have, run.targetCount - added);
        if (room <= 0) {
          skippedExisting += 1;
          continue;
        }

        const people = (await apollo.searchPeople(peopleSearchParams(filters, bucket, rules, org.id, perCompany))).people ?? [];
        const known = new Set(
          (await prisma.prospect.findMany({ where: { apolloPersonId: { in: people.map((p) => p.id) } }, select: { apolloPersonId: true } })).map((p) => p.apolloPersonId),
        );
        const fresh = people.filter((p) => !known.has(p.id)).slice(0, room);
        skippedExisting += people.length - people.filter((p) => !known.has(p.id)).length;
        if (fresh.length > 0) {
          const inserted = await prisma.prospect.createManyAndReturn({
            data: fresh.map((p) => ({
              apolloPersonId: p.id,
              firstName: p.first_name ?? null,
              lastNameObfuscated: p.last_name_obfuscated ?? null,
              title: p.title ?? null,
              companyId: company.id,
              stage: "SOURCED" as const,
              sourcedBySearchId: run.id,
              raw: p as object,
            })),
            skipDuplicates: true, // a concurrent run saved the same person first
            select: { id: true },
          });
          skippedExisting += fresh.length - inserted.length;
          if (inserted.length > 0) {
            await prisma.prospectStageEvent.createMany({
              data: inserted.map((p) => ({ prospectId: p.id, fromStage: null, toStage: "SOURCED" as const, actorType: "SYSTEM" as const, reason: `search: ${run.preset.name}` })),
            });
            added += inserted.length;
          }
        }
        // Checkpoint every few companies, and notice a cancel.
        if (i % 5 === 4) {
          await save();
          if (await isCancelled(prisma, run.id)) {
            log.info("source.cancelled", { searchRunId: run.id, added });
            return;
          }
        }
      }
      const totalPages = res.pagination?.total_pages ?? pos.page;
      if (pos.page >= totalPages) break;
      pos.page += 1;
      pos.index = 0;
      await save();
    }

    await save();
    const done = await prisma.searchRun.updateMany({ where: { id: run.id, status: "RUNNING" }, data: { status: "SUCCEEDED", finishedAt: new Date() } });
    if (done.count > 0) {
      await audit(prisma, {
        actor: userActor(run.startedById),
        action: "SEARCH_RUN_FINISHED",
        entityType: "SearchRun",
        entityId: run.id,
        payload: { prospectsAdded: added, companiesFound, skippedExisting, skippedSuppressed },
      });
    }
    log.info("source.done", { searchRunId: run.id, added, companiesFound, skippedExisting, skippedSuppressed });
  } catch (err) {
    await save({ error: errorText(err).slice(0, 500) }).catch(() => undefined);
    throw err; // pg-boss retries; the run resumes from the saved position
  }
}

/** Called when pg-boss gives up on a run for good. */
export async function failSearch(prisma: PrismaClient, searchRunId: string, error: string): Promise<void> {
  await prisma.searchRun.updateMany({
    where: { id: searchRunId, status: { in: ["QUEUED", "RUNNING", "PREVIEWING"] } },
    data: { status: "FAILED", error: error.slice(0, 500), finishedAt: new Date() },
  });
}
