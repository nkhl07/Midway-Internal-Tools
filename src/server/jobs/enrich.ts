/**
 * Enrichment job: reveal business emails for SOURCED prospects, 10 per Apollo call.
 *
 * "Never enrich the same person twice" is enforced in two places:
 *   - requestEnrichment() stamps enrichRequestedAt in one conditional UPDATE, so a
 *     prospect can be put into at most one enrichment batch, ever.
 *   - this job skips anyone whose enrichedAt is already set, so a retried job does
 *     not pay again for chunks that already finished.
 *
 * Personal emails and phone numbers are never requested (the client always sends
 * reveal_personal_emails=false and reveal_phone_number=false).
 */
import type { PrismaClient } from "@/generated/prisma/client";
import type { ApolloClient } from "@/server/apollo/client";
import type { ApolloMatchedPerson } from "@/server/apollo/schemas";
import { audit, userActor } from "@/server/audit";
import { applyEnrichment, type EnrichmentResult } from "@/server/dedup/identity";
import { log } from "@/server/log";
import { bucketForEmployeeCount, getRules, type Rules } from "@/server/settings";

const CHUNK = 10;

type Deps = { prisma: PrismaClient; apollo: ApolloClient };

export type EnrichSummary = { requested: number; ready: number; unreachable: number; suppressed: number; duplicate: number; notFound: number; credits: number };

/**
 * Reserve prospects for enrichment. Returns the ids this call reserved: only
 * SOURCED prospects that were never requested before. Run by the web process
 * before the job is queued.
 */
export async function requestEnrichment(
  prisma: PrismaClient,
  input: { userId: string; searchRunId?: string; prospectIds?: string[]; limit: number },
): Promise<string[]> {
  const limit = Math.max(0, Math.min(input.limit, 2000));
  if (limit === 0) return [];
  return prisma.$transaction(async (tx) => {
    const candidates = await tx.prospect.findMany({
      where: {
        stage: "SOURCED",
        enrichRequestedAt: null,
        apolloPersonId: { not: null },
        ...(input.searchRunId ? { sourcedBySearchId: input.searchRunId } : {}),
        ...(input.prospectIds ? { id: { in: input.prospectIds } } : {}),
      },
      select: { id: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: limit,
    });
    if (candidates.length === 0) return [];
    // The conditional UPDATE is what makes this safe when two members click at once.
    const reserved = await tx.prospect.updateManyAndReturn({
      where: { id: { in: candidates.map((c) => c.id) }, stage: "SOURCED", enrichRequestedAt: null },
      data: { enrichRequestedAt: new Date() },
      select: { id: true },
    });
    if (reserved.length > 0) {
      await audit(tx, {
        actor: userActor(input.userId),
        action: "ENRICHMENT_REQUESTED",
        entityType: "SearchRun",
        entityId: input.searchRunId ?? "all",
        payload: { count: reserved.length, estimatedCredits: reserved.length },
      });
    }
    return reserved.map((r) => r.id);
  });
}

/** How many prospects a request would reserve, for the credit estimate shown before confirming. */
export async function countEnrichable(prisma: PrismaClient, input: { searchRunId?: string }): Promise<number> {
  return prisma.prospect.count({
    where: {
      stage: "SOURCED",
      enrichRequestedAt: null,
      apolloPersonId: { not: null },
      ...(input.searchRunId ? { sourcedBySearchId: input.searchRunId } : {}),
    },
  });
}

/** Enrichment tells us the company's real headcount, industry and funding stage. */
async function updateCompanyFromMatch(prisma: PrismaClient, companyId: string | null, match: ApolloMatchedPerson, rules: Rules): Promise<void> {
  const org = match.organization;
  if (!companyId || !org) return;
  const employees = typeof org.estimated_num_employees === "number" ? org.estimated_num_employees : undefined;
  const bucket = bucketForEmployeeCount(rules, employees);
  await prisma.company.update({
    where: { id: companyId },
    data: {
      ...(employees !== undefined ? { employeeCount: employees } : {}),
      ...(bucket ? { sizeBucket: bucket } : {}),
      ...(org.industry ? { industry: org.industry } : {}),
      ...(org.latest_funding_stage ? { fundingStage: org.latest_funding_stage } : {}),
      ...(typeof org.founded_year === "number" ? { foundedYear: org.founded_year } : {}),
    },
  });
}

export async function enrichBatch({ prisma, apollo }: Deps, data: { prospectIds: string[]; userId: string; searchRunId?: string }): Promise<EnrichSummary> {
  const rules = await getRules(prisma);
  const summary: EnrichSummary = { requested: 0, ready: 0, unreachable: 0, suppressed: 0, duplicate: 0, notFound: 0, credits: 0 };

  // Only what still needs doing: a retry skips chunks that already finished.
  const todo = await prisma.prospect.findMany({
    where: { id: { in: data.prospectIds }, enrichedAt: null, enrichRequestedAt: { not: null }, stage: "SOURCED", apolloPersonId: { not: null } },
    select: { id: true, apolloPersonId: true, companyId: true },
    orderBy: { id: "asc" },
  });
  summary.requested = todo.length;

  for (let i = 0; i < todo.length; i += CHUNK) {
    const chunk = todo.slice(i, i + CHUNK);
    const res = await apollo.bulkMatchPeople(chunk.map((p) => p.apolloPersonId!));
    const matches = res.matches ?? [];
    // Matches come back in request order with null for "not found"; index by id as well in case order drifts.
    const byId = new Map(matches.filter((m): m is ApolloMatchedPerson => m !== null).map((m) => [m.id, m]));

    const credits = typeof res.credits_consumed === "number" ? res.credits_consumed : byId.size;
    summary.credits += credits;
    await prisma.creditLedger.create({
      data: { action: "PEOPLE_BULK_MATCH", creditsUsed: credits, prospectIds: chunk.map((p) => p.id), searchRunId: data.searchRunId ?? null, userId: data.userId },
    });
    if (data.searchRunId) {
      await prisma.searchRun.update({ where: { id: data.searchRunId }, data: { creditsUsed: { increment: credits } } });
    }

    for (const [n, p] of chunk.entries()) {
      const match = byId.get(p.apolloPersonId!) ?? (matches[n]?.id === p.apolloPersonId ? matches[n] : null);
      let result: EnrichmentResult;
      if (!match) {
        summary.notFound += 1;
        result = await applyEnrichment(prisma, p.id, { email: null, emailStatus: "not_found" }, { requireVerifiedEmail: rules.requireVerifiedEmail });
      } else {
        await updateCompanyFromMatch(prisma, p.companyId, match, rules);
        result = await applyEnrichment(
          prisma,
          p.id,
          {
            email: match.email,
            emailStatus: match.email_status,
            firstName: match.first_name,
            lastName: match.last_name,
            title: match.title,
            seniority: match.seniority,
            linkedinUrl: match.linkedin_url,
          },
          { requireVerifiedEmail: rules.requireVerifiedEmail },
        );
      }
      if (result.outcome === "READY") summary.ready += 1;
      else if (result.outcome === "UNREACHABLE") summary.unreachable += 1;
      else if (result.outcome === "SUPPRESSED") summary.suppressed += 1;
      else summary.duplicate += 1;
    }
  }
  log.info("enrich.done", { ...summary, searchRunId: data.searchRunId });
  return summary;
}
