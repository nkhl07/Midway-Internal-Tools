import { beforeEach, describe, expect, it } from "vitest";
import type { CompanySearchParams, PeopleSearchParams } from "@/server/apollo/client";
import { ApolloApiError } from "@/server/apollo/client";
import { MockApolloClient } from "@/server/apollo/mock-client";
import { SYSTEM } from "@/server/audit";
import { claimNext } from "@/server/dedup/claim";
import { addSuppression } from "@/server/dedup/suppression";
import { countEnrichable, enrichBatch, requestEnrichment } from "@/server/jobs/enrich";
import { previewSearch, runSearch } from "@/server/jobs/source";
import { DEFAULT_RULES } from "@/server/settings";
import { parsePresetFilters } from "@/server/sourcing/filters";
import { prisma, resetDb } from "./helpers/db";
import { makeWorld, type World } from "./helpers/factory";

let w: World;
let mock: MockApolloClient;
beforeEach(async () => {
  await resetDb();
  w = await makeWorld();
  mock = new MockApolloClient();
});

async function makeRun(over: { bucket?: "SMALL" | "LARGE"; target?: number; filters?: object; status?: "PREVIEWING" | "QUEUED" } = {}) {
  const bucket = over.bucket ?? "SMALL";
  const filters = parsePresetFilters(over.filters ?? { keywordTags: ["startup"] });
  const preset = await prisma.searchPreset.create({ data: { name: `preset-${Math.random()}`, sizeBucket: bucket, filters } });
  return prisma.searchRun.create({
    data: { presetId: preset.id, startedById: w.marcus.id, targetCount: over.target ?? 20, filters, status: over.status ?? "QUEUED" },
  });
}
const deps = () => ({ prisma, apollo: mock });
const reload = (id: string) => prisma.searchRun.findUniqueOrThrow({ where: { id } });

describe("search preview", () => {
  it("counts matching companies with one call and records the credit", async () => {
    const run = await makeRun({ status: "PREVIEWING" });
    await previewSearch(deps(), { searchRunId: run.id });
    const after = await reload(run.id);
    expect(after.status).toBe("PREVIEWED");
    expect(after.previewTotal).toBeGreaterThan(0);
    expect(mock.callCount("searchCompanies")).toBe(1);
    expect(Number(after.creditsUsed)).toBe(1);
    expect(await prisma.creditLedger.count({ where: { action: "COMPANY_SEARCH", searchRunId: run.id } })).toBe(1);
    expect(await prisma.prospect.count()).toBe(0); // a preview saves nobody
  });
});

describe("search run", () => {
  it("small companies: asks for VP and above within 11-200 employees, saves prospects as SOURCED", async () => {
    const run = await makeRun({ bucket: "SMALL", target: 12 });
    await runSearch(deps(), { searchRunId: run.id });

    const companyCall = mock.calls.find((c) => c.method === "searchCompanies")!.args as CompanySearchParams;
    expect(companyCall.organization_num_employees_ranges).toEqual(["11,200"]);
    expect(companyCall.q_organization_keyword_tags).toEqual(["startup"]);
    const peopleCalls = mock.calls.filter((c) => c.method === "searchPeople").map((c) => c.args as PeopleSearchParams);
    expect(peopleCalls.length).toBeGreaterThan(0);
    for (const p of peopleCalls) {
      expect(p.person_seniorities).toEqual(DEFAULT_RULES.seniorities.SMALL);
      expect(p.person_seniorities).not.toContain("director");
      expect(p.organization_ids).toHaveLength(1);
    }

    const after = await reload(run.id);
    expect(after).toMatchObject({ status: "SUCCEEDED", prospectsAdded: 12 });
    const prospects = await prisma.prospect.findMany({ include: { company: true } });
    expect(prospects).toHaveLength(12);
    for (const p of prospects) {
      expect(p).toMatchObject({ stage: "SOURCED", email: null, sourcedBySearchId: run.id });
      expect(p.lastNameObfuscated).toContain("*"); // search gives no real last name and no email
      expect(p.company!.sizeBucket).toBe("SMALL");
      // Every sourced person really is VP+ at an 11-200 person company.
      const person = mock.people.find((x) => x.id === p.apolloPersonId)!;
      const org = mock.organizations.find((o) => o.id === person.organization_id)!;
      expect(DEFAULT_RULES.seniorities.SMALL).toContain(person.seniority);
      expect(org.estimated_num_employees).toBeGreaterThanOrEqual(11);
      expect(org.estimated_num_employees).toBeLessThanOrEqual(200);
    }
    expect(await prisma.prospectStageEvent.count({ where: { toStage: "SOURCED" } })).toBe(12);
    expect(mock.callCount("bulkMatchPeople")).toBe(0); // sourcing never spends enrichment credits
  });

  it("large companies: Director and above within 201-2000", async () => {
    const run = await makeRun({ bucket: "LARGE", target: 10 });
    await runSearch(deps(), { searchRunId: run.id });
    const p = mock.calls.find((c) => c.method === "searchPeople")!.args as PeopleSearchParams;
    expect(p.person_seniorities).toEqual(DEFAULT_RULES.seniorities.LARGE);
    expect(p.person_seniorities).toContain("director");
    expect((mock.calls.find((c) => c.method === "searchCompanies")!.args as CompanySearchParams).organization_num_employees_ranges).toEqual(["201,2000"]);
    for (const row of await prisma.prospect.findMany()) {
      const person = mock.people.find((x) => x.id === row.apolloPersonId)!;
      const org = mock.organizations.find((o) => o.id === person.organization_id)!;
      expect(org.estimated_num_employees).toBeGreaterThan(200);
      expect(["manager", "senior", "entry"]).not.toContain(person.seniority);
    }
  });

  it("skips people already in the database and companies on the suppression list", async () => {
    const first = await makeRun({ target: 9 });
    await runSearch(deps(), { searchRunId: first.id });
    const saved = await prisma.prospect.findMany({ include: { company: true } });
    const blockedDomain = mock.organizations.find(
      (o) => o.estimated_num_employees >= 11 && o.estimated_num_employees <= 200 && o.keywords.includes("startup") && !saved.some((p) => p.company!.apolloOrgId === o.id),
    )!.primary_domain;
    await addSuppression(prisma, { value: blockedDomain, type: "DOMAIN", reason: "EXISTING_CLIENT", actor: SYSTEM });

    const second = await makeRun({ target: 500 });
    await runSearch(deps(), { searchRunId: second.id });
    const after = await reload(second.id);
    expect(after.status).toBe("SUCCEEDED");
    expect(after.skippedSuppressed).toBeGreaterThanOrEqual(1);
    expect(after.skippedExisting).toBeGreaterThanOrEqual(1);
    // Nobody twice, nobody from the suppressed company.
    const all = await prisma.prospect.findMany({ include: { company: true } });
    expect(new Set(all.map((p) => p.apolloPersonId)).size).toBe(all.length);
    expect(all.some((p) => p.company!.domain === blockedDomain)).toBe(false);
    expect(await prisma.company.count({ where: { domain: blockedDomain } })).toBe(0);
  });

  it("applies the founded-year post-filter and the per-company cap", async () => {
    const run = await makeRun({ target: 500, filters: { keywordTags: [], foundedYearMin: 2019 } });
    await runSearch(deps(), { searchRunId: run.id });
    const companies = await prisma.company.findMany({ include: { _count: { select: { prospects: true } } } });
    expect(companies.length).toBeGreaterThan(0);
    for (const c of companies) {
      expect(c.foundedYear).toBeGreaterThanOrEqual(2019);
      expect(c._count.prospects).toBeLessThanOrEqual(DEFAULT_RULES.prospectsPerCompanyWhenSourcing);
    }
  });

  it("resumes after a failure without duplicating anyone", async () => {
    const run = await makeRun({ target: 30 });
    let n = 0;
    const flaky = new Proxy(mock, {
      get(target, prop) {
        if (prop === "searchPeople") {
          return async (params: PeopleSearchParams) => {
            if (++n === 5) throw new ApolloApiError("mixed_people/api_search", 503, undefined, "upstream timeout");
            return target.searchPeople(params);
          };
        }
        const v = Reflect.get(target, prop, target) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    await expect(runSearch({ prisma, apollo: flaky }, { searchRunId: run.id })).rejects.toThrow(/503/);
    const mid = await reload(run.id);
    expect(mid.status).toBe("RUNNING");
    expect(mid.error).toContain("503");
    expect(mid.prospectsAdded).toBeLessThan(30);

    await runSearch(deps(), { searchRunId: run.id }); // the queue's retry
    const after = await reload(run.id);
    expect(after).toMatchObject({ status: "SUCCEEDED", prospectsAdded: 30, error: null });
    const all = await prisma.prospect.findMany();
    expect(all).toHaveLength(30);
    expect(new Set(all.map((p) => p.apolloPersonId)).size).toBe(30);
  });

  it("a cancelled or finished run does nothing", async () => {
    const run = await makeRun();
    await prisma.searchRun.update({ where: { id: run.id }, data: { status: "CANCELLED" } });
    await runSearch(deps(), { searchRunId: run.id });
    expect(mock.calls).toHaveLength(0);
  });
});

describe("enrichment", () => {
  async function sourced(target = 25) {
    const run = await makeRun({ target });
    await runSearch(deps(), { searchRunId: run.id });
    mock.calls = [];
    return run;
  }

  it("reserves each prospect once, even when two members confirm at the same moment", async () => {
    const run = await sourced(25);
    expect(await countEnrichable(prisma, { searchRunId: run.id })).toBe(25);
    const [a, b] = await Promise.all([
      requestEnrichment(prisma, { userId: w.marcus.id, searchRunId: run.id, limit: 25 }),
      requestEnrichment(prisma, { userId: w.sofia.id, searchRunId: run.id, limit: 25 }),
    ]);
    expect(a.length + b.length).toBe(25);
    expect(new Set([...a, ...b]).size).toBe(25);
    expect(await countEnrichable(prisma, { searchRunId: run.id })).toBe(0);
    expect(await requestEnrichment(prisma, { userId: w.marcus.id, searchRunId: run.id, limit: 25 })).toEqual([]);
  });

  it("enriches in tens, logs credits, and sorts people into READY / UNREACHABLE", async () => {
    const run = await sourced(25);
    const ids = await requestEnrichment(prisma, { userId: w.marcus.id, searchRunId: run.id, limit: 25 });
    const summary = await enrichBatch(deps(), { prospectIds: ids, userId: w.marcus.id, searchRunId: run.id });

    expect(mock.callCount("bulkMatchPeople")).toBe(3); // 10 + 10 + 5
    for (const c of mock.calls.filter((x) => x.method === "bulkMatchPeople")) expect((c.args as string[]).length).toBeLessThanOrEqual(10);
    expect(summary.requested).toBe(25);
    expect(summary.ready + summary.unreachable + summary.suppressed + summary.duplicate).toBe(25);
    expect(summary.ready).toBeGreaterThan(0);

    const ledger = await prisma.creditLedger.findMany({ where: { action: "PEOPLE_BULK_MATCH" } });
    expect(ledger).toHaveLength(3);
    expect(ledger.reduce((s, l) => s + Number(l.creditsUsed), 0)).toBe(summary.credits);
    expect(ledger.flatMap((l) => l.prospectIds).sort()).toEqual([...ids].sort());
    expect(ledger.every((l) => l.userId === w.marcus.id)).toBe(true);
    expect(summary.credits).toBe(mock.creditsConsumed - 1); // minus the company search page

    const rows = await prisma.prospect.findMany({ include: { company: true } });
    for (const p of rows) {
      expect(p.enrichedAt).not.toBeNull();
      const person = mock.people.find((x) => x.id === p.apolloPersonId)!;
      if (p.stage === "READY") {
        expect(p.emailStatus).toBe("verified");
        expect(p.emailNormalized).toBe(person.email!.toLowerCase());
        expect(p.lastName).toBe(person.last_name);
        expect(p.seniority).toBe(person.seniority);
      } else {
        expect(["UNREACHABLE", "DO_NOT_CONTACT"]).toContain(p.stage);
      }
      // Enrichment fills in the company's real headcount.
      expect(p.company!.employeeCount).toBe(mock.organizations.find((o) => o.id === person.organization_id)!.estimated_num_employees);
    }
    // READY prospects are now claimable.
    const claim = await claimNext(prisma, { senderUserId: w.marcus.id, mailboxId: w.mailbox.marcus.id, sequenceId: w.seq.founders.id, count: 3 });
    expect(claim.claimed).toHaveLength(3);
  });

  it("never pays twice: a retried job skips what is done, and nobody can be requested again", async () => {
    const run = await sourced(12);
    const ids = await requestEnrichment(prisma, { userId: w.marcus.id, searchRunId: run.id, limit: 12 });
    // The job dies after the first chunk of 10.
    let calls = 0;
    const dying = new Proxy(mock, {
      get(target, prop) {
        if (prop === "bulkMatchPeople") {
          return async (personIds: string[]) => {
            if (++calls === 2) throw new ApolloApiError("people/bulk_match", 500, undefined, "boom");
            return target.bulkMatchPeople(personIds);
          };
        }
        const v = Reflect.get(target, prop, target) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    await expect(enrichBatch({ prisma, apollo: dying }, { prospectIds: ids, userId: w.marcus.id })).rejects.toThrow(/boom/);
    expect(await prisma.prospect.count({ where: { enrichedAt: { not: null } } })).toBe(10);

    const before = mock.creditsConsumed;
    const retry = await enrichBatch(deps(), { prospectIds: ids, userId: w.marcus.id });
    expect(retry.requested).toBe(2); // only the unfinished two
    expect(mock.creditsConsumed - before).toBe(2);

    // A third run of the same job, and a fresh request, cost nothing.
    const again = await enrichBatch(deps(), { prospectIds: ids, userId: w.marcus.id });
    expect(again.requested).toBe(0);
    expect(await requestEnrichment(prisma, { userId: w.marcus.id, searchRunId: run.id, limit: 100 })).toEqual([]);
    expect(mock.creditsConsumed - before).toBe(2);
    const matched = mock.calls.filter((c) => c.method === "bulkMatchPeople").flatMap((c) => c.args as string[]);
    expect(new Set(matched).size).toBe(matched.length); // no person id was ever sent twice
  });
});
