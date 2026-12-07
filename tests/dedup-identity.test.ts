import { beforeEach, describe, expect, it } from "vitest";
import { MockApolloClient } from "@/server/apollo/mock-client";
import { SYSTEM } from "@/server/audit";
import { isUniqueViolation } from "@/server/db";
import { claimProspects } from "@/server/dedup/claim";
import { applyEnrichment } from "@/server/dedup/identity";
import { addSuppression } from "@/server/dedup/suppression";
import { prisma, resetDb } from "./helpers/db";
import { makeCompany, makeProspect, makeWorld, stageOf, type World } from "./helpers/factory";

let w: World;
let mock: MockApolloClient;
beforeEach(async () => {
  await resetDb();
  w = await makeWorld();
  mock = new MockApolloClient();
});

/** The fixture's planted pair: two Apollo person records for one human, same email in different case. */
function plantedPair() {
  const dup = mock.people.find((p) => p.title.includes("(duplicate profile)"))!;
  const original = mock.people.find((p) => p.id !== dup.id && p.email?.toLowerCase() === dup.email!.toLowerCase())!;
  return { original, dup };
}

async function sourcedPair() {
  const { original, dup } = plantedPair();
  const company = await makeCompany({ domain: "swiftport.example", apolloOrgId: original.organization_id });
  const a = await makeProspect({ company, apolloPersonId: original.id, email: null, stage: "SOURCED" });
  const b = await makeProspect({ company, apolloPersonId: dup.id, email: null, stage: "SOURCED" });
  return { a, b, original, dup };
}

const opts = { requireVerifiedEmail: true };

describe("same email under two Apollo person ids", () => {
  it("the fixture really has such a pair", () => {
    const { original, dup } = plantedPair();
    expect(original.id).not.toBe(dup.id);
    expect(original.email).not.toBe(dup.email); // differs by case only
  });

  it("the second record is parked as a duplicate and can never be claimed", async () => {
    const { a, b, original, dup } = await sourcedPair();
    const res = await mock.bulkMatchPeople([original.id, dup.id]);
    const [m1, m2] = res.matches!;

    expect(await applyEnrichment(prisma, a.id, { email: m1!.email, emailStatus: m1!.email_status, seniority: m1!.seniority }, opts)).toEqual({ outcome: "READY" });
    expect(await applyEnrichment(prisma, b.id, { email: m2!.email, emailStatus: m2!.email_status, seniority: m2!.seniority }, opts)).toEqual({
      outcome: "DUPLICATE",
      duplicateOfId: a.id,
    });

    const dupRow = await prisma.prospect.findUniqueOrThrow({ where: { id: b.id } });
    expect(dupRow).toMatchObject({ email: null, emailNormalized: null, duplicateOfId: a.id, stage: "DO_NOT_CONTACT" });
    expect(dupRow.enrichedAt).not.toBeNull(); // never enriched (and charged) a second time
    expect(await prisma.auditEvent.count({ where: { action: "PROSPECT_DUPLICATE", entityId: b.id } })).toBe(1);

    const r = await claimProspects(prisma, { senderUserId: w.marcus.id, mailboxId: w.mailbox.marcus.id, sequenceId: w.seq.founders.id }, [a.id, b.id]);
    expect(r.claimed).toEqual([a.id]);
    expect(r.rejected[0]).toMatchObject({ prospectId: b.id });
  });

  it("both enrichments landing at the same moment: still one holder of the email", async () => {
    for (let i = 0; i < 5; i++) {
      await resetDb();
      w = await makeWorld();
      const { a, b, original, dup } = await sourcedPair();
      const results = await Promise.all([
        applyEnrichment(prisma, a.id, { email: original.email, emailStatus: "verified" }, opts),
        applyEnrichment(prisma, b.id, { email: dup.email, emailStatus: "verified" }, opts),
      ]);
      expect(results.map((r) => r.outcome).sort()).toEqual(["DUPLICATE", "READY"]);
      expect(await prisma.prospect.count({ where: { emailNormalized: "ethan.mensah@swiftport.example" } })).toBe(1);
      expect(await prisma.prospect.count({ where: { stage: "READY" } })).toBe(1);
    }
  });

  it("the database itself refuses a second row with the email, whatever the code does", async () => {
    await makeProspect({ email: "one@person.example" });
    const err = await makeProspect({ email: "ONE@person.example " }).catch((e: unknown) => e);
    expect(isUniqueViolation(err)).toBe(true);
    // And refuses a normalized column that doesn't match the email.
    await expect(
      prisma.prospect.create({ data: { email: "Two@Person.example", emailNormalized: "something-else@person.example" } }),
    ).rejects.toThrow();
    // Same for Apollo person and contact ids.
    await makeProspect({ apolloPersonId: "p-1" });
    expect(isUniqueViolation(await makeProspect({ apolloPersonId: "p-1" }).catch((e: unknown) => e))).toBe(true);
  });
});

describe("enrichment outcomes", () => {
  it("verified email -> READY, with the real name filled in", async () => {
    const p = await makeProspect({ email: null, stage: "SOURCED" });
    const r = await applyEnrichment(prisma, p.id, { email: " Vp@Fresh.example ", emailStatus: "verified", lastName: "Okonkwo" }, opts);
    expect(r).toEqual({ outcome: "READY" });
    const row = await prisma.prospect.findUniqueOrThrow({ where: { id: p.id } });
    expect(row).toMatchObject({ email: "Vp@Fresh.example", emailNormalized: "vp@fresh.example", lastName: "Okonkwo", stage: "READY" });
  });

  it("no email, or an unverified one -> UNREACHABLE", async () => {
    const none = await makeProspect({ email: null, stage: "SOURCED" });
    const guess = await makeProspect({ email: null, stage: "SOURCED" });
    expect((await applyEnrichment(prisma, none.id, { email: null, emailStatus: "unavailable" }, opts)).outcome).toBe("UNREACHABLE");
    expect((await applyEnrichment(prisma, guess.id, { email: "guess@maybe.example", emailStatus: "extrapolated" }, opts)).outcome).toBe("UNREACHABLE");
    expect(await stageOf(none.id)).toBe("UNREACHABLE");
    // With the admin setting off, an unverified email is accepted.
    const lax = await makeProspect({ email: null, stage: "SOURCED" });
    expect((await applyEnrichment(prisma, lax.id, { email: "lax@maybe.example", emailStatus: "extrapolated" }, { requireVerifiedEmail: false })).outcome).toBe("READY");
  });

  it("an email on the suppression list -> DO_NOT_CONTACT straight away", async () => {
    await addSuppression(prisma, { value: "blocked.example", type: "DOMAIN", reason: "MANUAL", actor: SYSTEM });
    const p = await makeProspect({ email: null, stage: "SOURCED" });
    const r = await applyEnrichment(prisma, p.id, { email: "ceo@blocked.example", emailStatus: "verified" }, opts);
    expect(r.outcome).toBe("SUPPRESSED");
    expect(await stageOf(p.id)).toBe("DO_NOT_CONTACT");
  });
});
