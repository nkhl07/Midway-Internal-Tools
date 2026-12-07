import { beforeEach, describe, expect, it } from "vitest";
import { bucketForEmployeeCount, DEFAULT_RULES, getRules, saveRules } from "@/server/settings";
import { prisma, resetDb } from "./helpers/db";

describe("rules settings", () => {
  beforeEach(resetDb);

  it("returns defaults when nothing is stored", async () => {
    expect(await getRules(prisma)).toEqual(DEFAULT_RULES);
  });

  it("default seniorities match the brief: VP and above for small, Director and above for large", () => {
    expect(DEFAULT_RULES.seniorities.SMALL).not.toContain("director");
    expect(DEFAULT_RULES.seniorities.SMALL).toContain("vp");
    expect(DEFAULT_RULES.seniorities.LARGE).toContain("director");
    expect(DEFAULT_RULES.seniorities.LARGE).not.toContain("manager");
  });

  it("stores and reads back a change", async () => {
    await saveRules(prisma, { ...DEFAULT_RULES, maxActiveProspectsPerCompany: 1 }, null);
    expect((await getRules(prisma)).maxActiveProspectsPerCompany).toBe(1);
  });

  it("fills in settings added after the document was stored", async () => {
    await prisma.appSetting.create({ data: { key: "rules", value: { maxActiveProspectsPerCompany: 3 } } });
    const rules = await getRules(prisma);
    expect(rules.maxActiveProspectsPerCompany).toBe(3);
    expect(rules.sizeBuckets).toEqual(DEFAULT_RULES.sizeBuckets);
  });

  it("rejects overlapping buckets", async () => {
    const bad = { ...DEFAULT_RULES, sizeBuckets: { SMALL: { min: 11, max: 300 }, LARGE: { min: 201, max: 2000 } } };
    await expect(saveRules(prisma, bad, null)).rejects.toThrow();
  });

  it("falls back to defaults if the stored document is invalid", async () => {
    await prisma.appSetting.create({ data: { key: "rules", value: { requireVerifiedEmail: "nope" } } });
    expect(await getRules(prisma)).toEqual(DEFAULT_RULES);
  });

  it("buckets a headcount", () => {
    expect(bucketForEmployeeCount(DEFAULT_RULES, 10)).toBeNull();
    expect(bucketForEmployeeCount(DEFAULT_RULES, 11)).toBe("SMALL");
    expect(bucketForEmployeeCount(DEFAULT_RULES, 200)).toBe("SMALL");
    expect(bucketForEmployeeCount(DEFAULT_RULES, 201)).toBe("LARGE");
    expect(bucketForEmployeeCount(DEFAULT_RULES, 2000)).toBe("LARGE");
    expect(bucketForEmployeeCount(DEFAULT_RULES, 2001)).toBeNull();
    expect(bucketForEmployeeCount(DEFAULT_RULES, null)).toBeNull();
  });
});
