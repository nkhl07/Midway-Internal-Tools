import { beforeEach, describe, expect, it } from "vitest";
import { claimNext, claimProspects, releaseClaim } from "@/server/dedup/claim";
import { addSuppression } from "@/server/dedup/suppression";
import { SYSTEM } from "@/server/audit";
import { DEFAULT_RULES, saveRules } from "@/server/settings";
import { prisma, resetDb } from "./helpers/db";
import { makeCompany, makeProspect, makeReadyPool, makeWorld, stageOf, type World } from "./helpers/factory";

let w: World;
beforeEach(async () => {
  await resetDb();
  w = await makeWorld();
});

const ctx = (who: "marcus" | "sofia" | "daniel") => ({
  senderUserId: w[who].id,
  mailboxId: w.mailbox[who].id,
  sequenceId: w.seq.founders.id,
});

describe("claim: two members, one prospect, same moment", () => {
  it("exactly one wins and the loser is told who has it", async () => {
    // Repeat to give the race many chances to go wrong.
    for (let i = 0; i < 15; i++) {
      const p = await makeProspect();
      const [a, b] = await Promise.all([
        claimProspects(prisma, ctx("marcus"), [p.id]),
        claimProspects(prisma, ctx("sofia"), [p.id]),
      ]);
      const winners = [a, b].filter((r) => r.claimed.length === 1);
      const losers = [a, b].filter((r) => r.claimed.length === 0);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);

      const row = await prisma.prospect.findUniqueOrThrow({ where: { id: p.id }, include: { owner: true } });
      expect(row.stage).toBe("CLAIMED");
      expect(losers[0]!.rejected[0]).toMatchObject({
        prospectId: p.id,
        code: "ALREADY_CLAIMED",
        message: `Already claimed by ${row.owner!.name}.`,
      });
      // One claim in the history, not two.
      expect(await prisma.prospectStageEvent.count({ where: { prospectId: p.id, toStage: "CLAIMED" } })).toBe(1);
      expect(await prisma.auditEvent.count({ where: { entityId: p.id, action: "PROSPECT_CLAIMED" } })).toBe(1);
    }
  });

  it("three members taking 'the next 10' at once never share a prospect", async () => {
    const pool = await makeReadyPool(30);
    const results = await Promise.all([
      claimNext(prisma, { ...ctx("marcus"), count: 10 }),
      claimNext(prisma, { ...ctx("sofia"), count: 10 }),
      claimNext(prisma, { ...ctx("daniel"), count: 10 }),
    ]);
    const all = results.flatMap((r) => r.claimed);
    expect(new Set(all).size).toBe(all.length); // no prospect claimed twice
    for (const r of results) expect(r.claimed).toHaveLength(10); // nobody starved by another's locks
    const owners = await prisma.prospect.groupBy({ by: ["ownerUserId"], where: { id: { in: pool.map((p) => p.id) } }, _count: true });
    expect(owners).toHaveLength(3);
  });

  it("a second claim by the same member is refused too", async () => {
    const p = await makeProspect();
    expect((await claimProspects(prisma, ctx("marcus"), [p.id])).claimed).toEqual([p.id]);
    const again = await claimProspects(prisma, ctx("marcus"), [p.id]);
    expect(again.claimed).toEqual([]);
    expect(again.rejected[0]!.code).toBe("ALREADY_CLAIMED");
  });
});

describe("claim: mailbox daily cap", () => {
  it("holds under concurrent claims on one mailbox", async () => {
    await prisma.mailbox.update({ where: { id: w.mailbox.marcus.id }, data: { dailyNewContactCap: 5 } });
    await makeReadyPool(12);
    const [a, b] = await Promise.all([
      claimNext(prisma, { ...ctx("marcus"), count: 4 }),
      claimNext(prisma, { ...ctx("marcus"), count: 4 }),
    ]);
    expect(a.claimed.length + b.claimed.length).toBe(5);
    expect([...a.rejected, ...b.rejected].some((r) => r.code === "MAILBOX_CAP")).toBe(true);
    expect(await prisma.prospect.count({ where: { stage: "CLAIMED" } })).toBe(5);
  });

  it("is per mailbox: the member's second mailbox has its own allowance", async () => {
    await prisma.mailbox.updateMany({ where: { userId: w.marcus.id }, data: { dailyNewContactCap: 2 } });
    await makeReadyPool(6);
    const first = await claimNext(prisma, { ...ctx("marcus"), count: 3 });
    const second = await claimNext(prisma, { ...ctx("marcus"), mailboxId: w.mailbox.marcus2.id, count: 3 });
    expect(first.claimed).toHaveLength(2);
    expect(second.claimed).toHaveLength(2);
  });

  it("releasing a claim frees the slot", async () => {
    await prisma.mailbox.update({ where: { id: w.mailbox.marcus.id }, data: { dailyNewContactCap: 1 } });
    const [p1, p2] = await makeReadyPool(2);
    expect((await claimProspects(prisma, ctx("marcus"), [p1!.id])).claimed).toHaveLength(1);
    expect((await claimProspects(prisma, ctx("marcus"), [p2!.id])).rejected[0]!.code).toBe("MAILBOX_CAP");

    // Only the owner or an admin can release.
    expect(await releaseClaim(prisma, { prospectId: p1!.id, actorUserId: w.sofia.id, actorIsAdmin: false })).toMatchObject({ ok: false });
    expect(await releaseClaim(prisma, { prospectId: p1!.id, actorUserId: w.marcus.id, actorIsAdmin: false })).toEqual({ ok: true });
    expect(await stageOf(p1!.id)).toBe("READY");
    expect((await claimProspects(prisma, ctx("marcus"), [p2!.id])).claimed).toHaveLength(1);
  });
});

describe("claim: company rules", () => {
  it("two members racing for colleagues at one company: only one gets the company", async () => {
    for (let i = 0; i < 8; i++) {
      const company = await makeCompany();
      const p1 = await makeProspect({ company });
      const p2 = await makeProspect({ company });
      const [a, b] = await Promise.all([
        claimProspects(prisma, ctx("marcus"), [p1.id]),
        claimProspects(prisma, ctx("sofia"), [p2.id]),
      ]);
      expect(a.claimed.length + b.claimed.length).toBe(1);
      const loser = a.claimed.length === 0 ? a : b;
      expect(loser.rejected[0]!.code).toBe("COMPANY_OWNED_BY_OTHER");
    }
  });

  it("blocks other members once a company has an owner", async () => {
    const company = await makeCompany({ ownerUserId: w.marcus.id });
    const p = await makeProspect({ company });
    const r = await claimProspects(prisma, ctx("sofia"), [p.id]);
    expect(r.rejected[0]).toMatchObject({ code: "COMPANY_OWNED_BY_OTHER", message: `${company.name} belongs to Marcus Lee.` });
    // "next N" quietly passes over it instead.
    const other = await makeProspect();
    const n = await claimNext(prisma, { ...ctx("sofia"), count: 2 });
    expect(n.claimed).toEqual([other.id]);
  });

  it("allows at most 2 active prospects per company", async () => {
    const company = await makeCompany();
    const ps = [await makeProspect({ company }), await makeProspect({ company }), await makeProspect({ company })];
    const r = await claimProspects(prisma, ctx("marcus"), ps.map((p) => p.id));
    expect(r.claimed).toHaveLength(2);
    expect(r.rejected).toHaveLength(1);
    expect(r.rejected[0]!.code).toBe("COMPANY_LIMIT");
  });

  it("small company: VP and above only. Large company: Director and above", async () => {
    const small = await makeCompany({ employeeCount: 80, sizeBucket: "SMALL" });
    const large = await makeCompany({ employeeCount: 900, sizeBucket: "LARGE" });
    const directorSmall = await makeProspect({ company: small, seniority: "director" });
    const vpSmall = await makeProspect({ company: small, seniority: "vp" });
    const directorLarge = await makeProspect({ company: large, seniority: "director" });
    const managerLarge = await makeProspect({ company: large, seniority: "manager" });
    const r = await claimProspects(prisma, ctx("marcus"), [directorSmall.id, vpSmall.id, directorLarge.id, managerLarge.id]);
    expect(r.claimed.sort()).toEqual([vpSmall.id, directorLarge.id].sort());
    expect(r.rejected.map((x) => x.code)).toEqual(["SENIORITY_NOT_ALLOWED", "SENIORITY_NOT_ALLOWED"]);
  });

  it("uses the real headcount, not the bucket the search assumed", async () => {
    // Sourced as SMALL, but enrichment says 5,000 employees: outside both buckets.
    const company = await makeCompany({ employeeCount: 5000, sizeBucket: "SMALL" });
    const p = await makeProspect({ company });
    expect((await claimProspects(prisma, ctx("marcus"), [p.id])).rejected[0]!.code).toBe("COMPANY_SIZE_OUT_OF_RANGE");
  });

  it("follows the admin's settings", async () => {
    await saveRules(prisma, { ...DEFAULT_RULES, maxActiveProspectsPerCompany: 1, requireVerifiedEmail: false }, w.admin.id);
    const company = await makeCompany();
    const p1 = await makeProspect({ company, emailStatus: "unverified" });
    const p2 = await makeProspect({ company });
    const r = await claimProspects(prisma, ctx("marcus"), [p1.id, p2.id]);
    expect(r.claimed).toHaveLength(1);
    expect(r.rejected[0]!.code).toBe("COMPANY_LIMIT");
  });
});

describe("claim: the gate refuses people we must not email", () => {
  it("suppressed domain, suppressed address, suppressed company domain", async () => {
    const acme = await makeCompany({ domain: "acme.example" });
    const byEmailDomain = await makeProspect({ company: acme, email: "vp@acme.example" });
    // Personal-looking address at a company whose own domain is suppressed.
    const byCompanyDomain = await makeProspect({ company: acme, email: "vp@acme-mail.example" });
    const byAddress = await makeProspect({ email: "Jo@Other.example" });
    const fine = await makeProspect();
    await addSuppression(prisma, { value: "https://www.ACME.example/about", type: "DOMAIN", reason: "MANUAL", actor: SYSTEM });
    await addSuppression(prisma, { value: " jo@other.example ", type: "EMAIL", reason: "UNSUBSCRIBED", actor: SYSTEM });

    const r = await claimProspects(prisma, ctx("marcus"), [byEmailDomain.id, byCompanyDomain.id, byAddress.id, fine.id]);
    expect(r.claimed).toEqual([fine.id]);
    expect(r.rejected.map((x) => x.code)).toEqual(["SUPPRESSED", "SUPPRESSED", "SUPPRESSED"]);
    expect(r.rejected.find((x) => x.prospectId === byEmailDomain.id)!.message).toContain("acme.example");
  });

  it("an address that already received any outreach email", async () => {
    const p = await makeProspect({ email: "seen@before.example" });
    await prisma.emailMessage.create({
      data: { apolloMessageId: "m-1", toEmail: "Seen@Before.example", toEmailNormalized: "seen@before.example", status: "SENT", sentAt: new Date(), raw: {} },
    });
    expect((await claimProspects(prisma, ctx("marcus"), [p.id])).rejected[0]!.code).toBe("ALREADY_EMAILED");
  });

  it("unverified or missing email, do-not-contact company, wrong stage", async () => {
    const unverified = await makeProspect({ emailStatus: "unverified" });
    const noEmail = await makeProspect({ email: null });
    const dnc = await makeProspect({ company: await makeCompany({ doNotContact: true }) });
    const sourced = await makeProspect({ stage: "SOURCED" });
    const r = await claimProspects(prisma, ctx("marcus"), [unverified.id, noEmail.id, dnc.id, sourced.id, "missing-id"]);
    expect(r.claimed).toEqual([]);
    const code = (id: string) => r.rejected.find((x) => x.prospectId === id)!.code;
    expect(code(unverified.id)).toBe("EMAIL_NOT_VERIFIED");
    expect(code(noEmail.id)).toBe("NO_EMAIL");
    expect(code(dnc.id)).toBe("COMPANY_DO_NOT_CONTACT");
    expect(code(sourced.id)).toBe("WRONG_STAGE");
    expect(code("missing-id")).toBe("NOT_FOUND");
  });

  it("someone else's mailbox, an archived sequence, a deactivated member", async () => {
    const p = await makeProspect();
    const notMine = await claimProspects(prisma, { ...ctx("marcus"), mailboxId: w.mailbox.sofia.id }, [p.id]);
    expect(notMine.rejected[0]!.code).toBe("MAILBOX_INVALID");
    const archived = await claimProspects(prisma, { ...ctx("marcus"), sequenceId: w.seq.archived.id }, [p.id]);
    expect(archived.rejected[0]!.code).toBe("SEQUENCE_INACTIVE");
    await prisma.user.update({ where: { id: w.marcus.id }, data: { active: false } });
    expect((await claimProspects(prisma, ctx("marcus"), [p.id])).rejected[0]!.code).toBe("SENDER_INACTIVE");
    expect(await stageOf(p.id)).toBe("READY");
  });
});
