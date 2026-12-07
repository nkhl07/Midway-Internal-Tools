import { beforeEach, describe, expect, it } from "vitest";
import { parseCsv } from "@/lib/csv";
import { addMember, mapMailbox, updateMailbox, updateMember } from "@/server/admin/members";
import { reassignCompany, resolveConflict, setCompanyDoNotContact, updateRules } from "@/server/admin/rules";
import { addSuppressionEntry, importSuppressionCsv, parseSuppressionValue, removeSuppression, suppressedInSequence } from "@/server/admin/suppression";
import { MockApolloClient } from "@/server/apollo/mock-client";
import { findAllowedUser } from "@/server/auth/allowlist";
import { claimProspects } from "@/server/dedup/claim";
import { enrollBatch } from "@/server/dedup/enroll";
import { creditsUsed, emailsPerDay, emailStats, emailStatsBy, enrollmentCounts, outcomes, parseRange, rate } from "@/server/dashboard/metrics";
import { changeStageManually } from "@/server/pipeline/manual-stage";
import { getRules } from "@/server/settings";
import { syncDirectory } from "@/server/sync/directory";
import { syncAll } from "@/server/sync/run";
import { prisma, resetDb } from "./helpers/db";
import { makeCompany, makeProspect, makeWorld, type World } from "./helpers/factory";

let w: World;
let mock: MockApolloClient;
let clock: Date;
beforeEach(async () => {
  await resetDb();
  w = await makeWorld();
  clock = new Date("2026-11-02T15:00:00.000Z");
  mock = new MockApolloClient({ now: () => clock, outcome: (_c, step) => (step === 1 ? { opens: 1 } : {}) });
});
const auditCount = (action: string, entityId?: string) => prisma.auditEvent.count({ where: { action, ...(entityId ? { entityId } : {}) } });

describe("members", () => {
  it("adding a member lets that Google account sign in, and nobody else", async () => {
    expect(await findAllowedUser(prisma, "new.person@vt.test")).toBeNull();
    const r = await addMember(prisma, { name: "New Person", email: "  New.Person@VT.test ", role: "SENDER", adminUserId: w.admin.id });
    expect(r.ok).toBe(true);
    expect(await findAllowedUser(prisma, "new.person@vt.test")).toMatchObject({ role: "SENDER", name: "New Person" });
    expect(await auditCount("MEMBER_CHANGED")).toBe(1);

    const again = await addMember(prisma, { name: "Dup", email: "new.person@vt.test", role: "SENDER", adminUserId: w.admin.id });
    expect(again.ok).toBe(false);
    expect((await addMember(prisma, { name: "Bad", email: "not-an-email", role: "SENDER", adminUserId: w.admin.id })).ok).toBe(false);
  });

  it("a deactivated member can no longer sign in", async () => {
    const r = await updateMember(prisma, { userId: w.sofia.id, active: false, adminUserId: w.admin.id });
    expect(r.ok).toBe(true);
    expect(await findAllowedUser(prisma, w.sofia.email)).toBeNull();
    expect(await auditCount("MEMBER_CHANGED", w.sofia.id)).toBe(1);
  });

  it("the club can't be left without an admin", async () => {
    // The only admin can't demote or deactivate themself…
    expect((await updateMember(prisma, { userId: w.admin.id, role: "SENDER", adminUserId: w.admin.id })).ok).toBe(false);
    expect((await updateMember(prisma, { userId: w.admin.id, active: false, adminUserId: w.admin.id })).ok).toBe(false);
    // …but once there is a second admin, that one can demote the first.
    expect((await updateMember(prisma, { userId: w.marcus.id, role: "ADMIN", adminUserId: w.admin.id })).ok).toBe(true);
    expect((await updateMember(prisma, { userId: w.admin.id, role: "SENDER", adminUserId: w.marcus.id })).ok).toBe(true);
    // Now Marcus is the last admin and nobody can remove him.
    expect((await updateMember(prisma, { userId: w.marcus.id, active: false, adminUserId: w.marcus.id })).ok).toBe(false);
    expect(await prisma.user.count({ where: { role: "ADMIN", active: true } })).toBe(1);
  });

  it("one Apollo user can be linked to only one member", async () => {
    const r = await updateMember(prisma, { userId: w.sofia.id, apolloUserId: w.marcus.apolloUserId, adminUserId: w.admin.id });
    expect(r.ok).toBe(false);
    const cleared = await updateMember(prisma, { userId: w.sofia.id, apolloUserId: null, adminUserId: w.admin.id });
    expect(cleared.ok).toBe(true);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: w.sofia.id } })).apolloUserId).toBeNull();
  });

  it("maps an Apollo mailbox to a member, and only mailboxes Apollo actually lists", async () => {
    await syncDirectory({ prisma, apollo: mock }, clock);
    const hannah = await prisma.user.create({ data: { name: "Hannah Kim", email: "hannah.manual@vt.test", role: "SENDER" } });
    const marcus2 = w.mailbox.marcus2;

    const moved = await mapMailbox(prisma, { apolloEmailAccountId: marcus2.apolloEmailAccountId, userId: hannah.id, adminUserId: w.admin.id });
    expect(moved.ok).toBe(true);
    expect((await prisma.mailbox.findUniqueOrThrow({ where: { id: marcus2.id } })).userId).toBe(hannah.id);
    expect(await auditCount("MAILBOX_CHANGED", marcus2.id)).toBe(1);

    const unknown = await mapMailbox(prisma, { apolloEmailAccountId: "made-up", userId: hannah.id, adminUserId: w.admin.id });
    expect(unknown.ok).toBe(false);
  });

  it("changes a mailbox's daily cap within limits", async () => {
    expect((await updateMailbox(prisma, { mailboxId: w.mailbox.sofia.id, dailyNewContactCap: 25, adminUserId: w.admin.id })).ok).toBe(true);
    expect((await prisma.mailbox.findUniqueOrThrow({ where: { id: w.mailbox.sofia.id } })).dailyNewContactCap).toBe(25);
    expect((await updateMailbox(prisma, { mailboxId: w.mailbox.sofia.id, dailyNewContactCap: 0, adminUserId: w.admin.id })).ok).toBe(false);
    expect((await updateMailbox(prisma, { mailboxId: w.mailbox.sofia.id, dailyNewContactCap: 5000, adminUserId: w.admin.id })).ok).toBe(false);

    // A lower cap takes effect on the next claim.
    await updateMailbox(prisma, { mailboxId: w.mailbox.sofia.id, dailyNewContactCap: 1, adminUserId: w.admin.id });
    const a = await makeProspect();
    const b = await makeProspect();
    const claim = await claimProspects(prisma, { senderUserId: w.sofia.id, mailboxId: w.mailbox.sofia.id, sequenceId: w.seq.founders.id, now: clock }, [a.id, b.id]);
    expect(claim.claimed).toHaveLength(1);
    expect(claim.rejected[0]!.code).toBe("MAILBOX_CAP");
  });
});

describe("suppression list", () => {
  it("recognises emails and domains, however they are pasted", () => {
    expect(parseSuppressionValue(" Jane.Doe@Acme.com ")).toEqual({ value: "jane.doe@acme.com", type: "EMAIL" });
    expect(parseSuppressionValue("https://www.Acme.com/about")).toEqual({ value: "acme.com", type: "DOMAIN" });
    expect(parseSuppressionValue("acme.com")).toEqual({ value: "acme.com", type: "DOMAIN" });
    expect(parseSuppressionValue("jane@")).toBeNull();
    expect(parseSuppressionValue("just words")).toBeNull();
    expect(parseSuppressionValue("")).toBeNull();
  });

  it("imports a CSV: adds new entries, skips repeats, reports rows it can't read", async () => {
    await prisma.suppression.create({ data: { value: "old@client.example", type: "EMAIL", reason: "MANUAL" } });
    const csv = ["Email,Note", "ceo@client.example,Signed in March", "OLD@client.example,", "client-two.example,\"Whole company, per Priya\"", "not an address", "ceo@client.example,again", ""].join("\r\n");

    const r = await importSuppressionCsv(prisma, csv, { reason: "EXISTING_CLIENT", adminUserId: w.admin.id });
    expect(r).toMatchObject({ added: 2, alreadyListed: 2, invalid: ["not an address"], tooMany: false });

    const domain = await prisma.suppression.findUniqueOrThrow({ where: { value: "client-two.example" } });
    expect(domain).toMatchObject({ type: "DOMAIN", reason: "EXISTING_CLIENT", note: "Whole company, per Priya", addedByUserId: w.admin.id });
    expect(await auditCount("SUPPRESSION_ADDED")).toBe(2);

    // Running the same file again adds nothing.
    const second = await importSuppressionCsv(prisma, csv, { reason: "EXISTING_CLIENT", adminUserId: w.admin.id });
    expect(second.added).toBe(0);
  });

  it("an imported domain blocks claiming anyone at that company", async () => {
    const company = await makeCompany({ domain: "client-two.example" });
    const p = await makeProspect({ company });
    await importSuppressionCsv(prisma, "client-two.example", { reason: "EXISTING_CLIENT", adminUserId: w.admin.id });
    const claim = await claimProspects(prisma, { senderUserId: w.marcus.id, mailboxId: w.mailbox.marcus.id, sequenceId: w.seq.founders.id, now: clock }, [p.id]);
    expect(claim.claimed).toEqual([]);
    expect(claim.rejected[0]!.code).toBe("SUPPRESSED");
  });

  it("removing an entry is audited, and unsubscribes can't be removed", async () => {
    await addSuppressionEntry(prisma, { value: "someone@acme.example", reason: "MANUAL", adminUserId: w.admin.id });
    const manual = await prisma.suppression.findUniqueOrThrow({ where: { value: "someone@acme.example" } });
    expect((await removeSuppression(prisma, { id: manual.id, adminUserId: w.admin.id })).ok).toBe(true);
    expect(await prisma.suppression.count()).toBe(0);
    expect(await auditCount("SUPPRESSION_REMOVED")).toBe(1);

    const unsub = await prisma.suppression.create({ data: { value: "optout@acme.example", type: "EMAIL", reason: "UNSUBSCRIBED" } });
    expect((await removeSuppression(prisma, { id: unsub.id, adminUserId: w.admin.id })).ok).toBe(false);
    expect(await prisma.suppression.count()).toBe(1);
  });

  it("lists people who were suppressed after they were enrolled", async () => {
    const company = await makeCompany({ domain: "becameclient.example" });
    const p = await makeProspect({ company });
    await claimProspects(prisma, { senderUserId: w.marcus.id, mailboxId: w.mailbox.marcus.id, sequenceId: w.seq.founders.id, now: clock }, [p.id]);
    await enrollBatch(prisma, mock, { prospectIds: [p.id], senderUserId: w.marcus.id, now: clock });
    expect(await suppressedInSequence(prisma)).toEqual([]);

    await addSuppressionEntry(prisma, { value: "becameclient.example", reason: "EXISTING_CLIENT", adminUserId: w.admin.id });
    const hits = await suppressedInSequence(prisma);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ prospectId: p.id, matched: "becameclient.example" });
  });

  it("reads CSV with quotes, commas and blank lines", () => {
    expect(parseCsv('a,b\r\n"x, y","say ""hi"""\n\n c , d ')).toEqual([["a", "b"], ["x, y", 'say "hi"'], ["c", "d"]]);
    expect(parseCsv("﻿one")).toEqual([["one"]]);
  });
});

describe("company rules", () => {
  it("saves a change, audits what changed, and the gate uses it at once", async () => {
    // A director at a smaller startup is not allowed by default…
    const company = await makeCompany({ sizeBucket: "SMALL", employeeCount: 80 });
    const p = await makeProspect({ company, seniority: "director", title: "Director of Ops" });
    const ctx = { senderUserId: w.marcus.id, mailboxId: w.mailbox.marcus.id, sequenceId: w.seq.founders.id, now: clock };
    expect((await claimProspects(prisma, ctx, [p.id])).rejected[0]!.code).toBe("SENIORITY_NOT_ALLOWED");

    // …until an admin allows directors at smaller startups.
    const r = await updateRules(prisma, { seniorities: { SMALL: ["director", "vp", "c_suite", "founder", "owner", "partner"] } }, w.admin.id);
    expect(r.ok).toBe(true);
    expect((await getRules(prisma)).seniorities.LARGE).toContain("head"); // untouched section kept
    expect((await claimProspects(prisma, ctx, [p.id])).claimed).toEqual([p.id]);

    const audits = await prisma.auditEvent.findMany({ where: { action: "SETTING_CHANGED" } });
    expect(audits).toHaveLength(1);
    expect(Object.keys(audits[0]!.payload as object)).toEqual(["seniorities"]);
  });

  it("refuses rules that don't make sense", async () => {
    const overlap = await updateRules(prisma, { sizeBuckets: { SMALL: { min: 11, max: 500 } } }, w.admin.id);
    expect(overlap.ok).toBe(false);
    const none = await updateRules(prisma, { seniorities: { LARGE: [] } }, w.admin.id);
    expect(none.ok).toBe(false);
    const tooMany = await updateRules(prisma, { maxActiveProspectsPerCompany: 99 }, w.admin.id);
    expect(tooMany.ok).toBe(false);
    expect(await auditCount("SETTING_CHANGED")).toBe(0);
    expect((await getRules(prisma)).sizeBuckets.SMALL.max).toBe(200);
  });

  it("an admin can hand a company to another sender", async () => {
    const company = await makeCompany({ ownerUserId: w.marcus.id });
    const p = await makeProspect({ company });
    const sofia = { senderUserId: w.sofia.id, mailboxId: w.mailbox.sofia.id, sequenceId: w.seq.founders.id, now: clock };
    expect((await claimProspects(prisma, sofia, [p.id])).rejected[0]!.code).toBe("COMPANY_OWNED_BY_OTHER");

    expect((await reassignCompany(prisma, { companyId: company.id, ownerUserId: w.sofia.id, adminUserId: w.admin.id })).ok).toBe(true);
    expect((await claimProspects(prisma, sofia, [p.id])).claimed).toEqual([p.id]);
    expect(await auditCount("COMPANY_OWNER_SET", company.id)).toBe(1);
  });

  it("marking a company do-not-contact blocks claims there", async () => {
    const company = await makeCompany();
    const p = await makeProspect({ company });
    await setCompanyDoNotContact(prisma, { companyId: company.id, doNotContact: true, adminUserId: w.admin.id });
    const claim = await claimProspects(prisma, { senderUserId: w.marcus.id, mailboxId: w.mailbox.marcus.id, sequenceId: w.seq.founders.id, now: clock }, [p.id]);
    expect(claim.rejected[0]!.code).toBe("COMPANY_DO_NOT_CONTACT");
    expect(await auditCount("COMPANY_DNC_CHANGED", company.id)).toBe(1);
  });

  it("resolving a conflict records who did it and what was done", async () => {
    const c = await prisma.conflict.create({ data: { type: "DUPLICATE_RECIPIENT", dedupeKey: "dup:test", details: { email: "x@y.example" } } });
    expect((await resolveConflict(prisma, { conflictId: c.id, resolution: "  ", adminUserId: w.admin.id })).ok).toBe(false);
    expect((await resolveConflict(prisma, { conflictId: c.id, resolution: "Removed from the second sequence in Apollo.", adminUserId: w.admin.id })).ok).toBe(true);
    const after = await prisma.conflict.findUniqueOrThrow({ where: { id: c.id } });
    expect(after).toMatchObject({ resolved: true, resolvedById: w.admin.id, resolution: "Removed from the second sequence in Apollo." });
    expect((await resolveConflict(prisma, { conflictId: c.id, resolution: "again", adminUserId: w.admin.id })).ok).toBe(false);
    expect(await auditCount("CONFLICT_RESOLVED", c.id)).toBe(1);
  });
});

describe("dashboard numbers", () => {
  async function enroll(who: "marcus" | "sofia", n: number, sequence: keyof World["seq"] = "founders") {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push((await makeProspect()).id);
    await claimProspects(prisma, { senderUserId: w[who].id, mailboxId: w.mailbox[who].id, sequenceId: w.seq[sequence].id, now: clock }, ids);
    await enrollBatch(prisma, mock, { prospectIds: ids, senderUserId: w[who].id, now: clock });
    return ids;
  }

  it("counts people, per sender and per sequence, within the period", async () => {
    const marcusIds = await enroll("marcus", 3);
    await enroll("sofia", 2, "ops");
    await syncAll({ prisma, apollo: mock }, { now: clock });
    clock = new Date(clock.getTime() + 3_600_000);
    await syncAll({ prisma, apollo: mock }, { now: clock, manual: true });

    const { range } = parseRange("30", clock);
    const total = await emailStats(prisma, range);
    expect(total).toMatchObject({ emails: 5, people: 5, opened: 5, replied: 0, bounced: 0 });
    expect(rate(total.opened, total.people)).toBe(1);
    expect(rate(0, 0)).toBeNull();

    const bySender = await emailStatsBy(prisma, range, "sender");
    expect(bySender.get(w.marcus.id)!.people).toBe(3);
    expect(bySender.get(w.sofia.id)!.people).toBe(2);
    const bySequence = await emailStatsBy(prisma, range, "sequence");
    expect(bySequence.get(w.seq.founders.id)!.emails).toBe(3);
    expect(bySequence.get(w.seq.ops.id)!.emails).toBe(2);

    const enrolled = await enrollmentCounts(prisma, range);
    expect(enrolled.total).toBe(5);
    expect(enrolled.bySender.get(w.marcus.id)).toBe(3);
    expect(enrolled.bySequence.get(w.seq.ops.id)).toBe(2);

    // A member records two outcomes for one person and one for another.
    await changeStageManually(prisma, { prospectId: marcusIds[0]!, to: "INTERESTED", userId: w.marcus.id, isAdmin: false });
    await changeStageManually(prisma, { prospectId: marcusIds[0]!, to: "MEETING_BOOKED", userId: w.marcus.id, isAdmin: false });
    await changeStageManually(prisma, { prospectId: marcusIds[1]!, to: "INTERESTED", userId: w.marcus.id, isAdmin: false });
    // Stage events are stamped by the database, which rounds to the millisecond;
    // a margin keeps an event written this instant inside the (exclusive) end.
    const reached = await outcomes(prisma, { from: range.from, to: new Date(Date.now() + 1000) });
    expect(reached.get("")).toMatchObject({ INTERESTED: 2, MEETING_BOOKED: 1, WON: 0 });
    expect(reached.get(w.marcus.id)).toMatchObject({ INTERESTED: 2, MEETING_BOOKED: 1 });
    expect(reached.has(w.sofia.id)).toBe(false);

    // Nothing from before the period leaks in.
    const earlier = { from: new Date(clock.getTime() - 60 * 86_400_000), to: new Date(clock.getTime() - 30 * 86_400_000) };
    expect((await emailStats(prisma, earlier)).emails).toBe(0);
    expect((await enrollmentCounts(prisma, earlier)).total).toBe(0);
  });

  it("emails per day fills in the quiet days", async () => {
    await enroll("marcus", 2);
    await syncAll({ prisma, apollo: mock }, { now: clock });
    const days = await emailsPerDay(prisma, { from: new Date(clock.getTime() - 3 * 86_400_000), to: new Date(clock.getTime() + 3_600_000) }, "America/New_York");
    expect(days.map((d) => d.day)).toEqual(["2026-10-30", "2026-10-31", "2026-11-01", "2026-11-02"]);
    expect(days.map((d) => d.sent)).toEqual([0, 0, 0, 2]);
  });

  it("adds up credits spent in the period", async () => {
    await prisma.creditLedger.create({ data: { action: "PEOPLE_BULK_MATCH", creditsUsed: 7.5, prospectIds: [], createdAt: new Date(clock.getTime() - 86_400_000) } });
    await prisma.creditLedger.create({ data: { action: "PEOPLE_BULK_MATCH", creditsUsed: 2, prospectIds: [], createdAt: new Date(clock.getTime() - 40 * 86_400_000) } });
    expect(await creditsUsed(prisma, parseRange("30", clock).range)).toBe(7.5);
    expect(await creditsUsed(prisma, parseRange("all", clock).range)).toBe(9.5);
    expect(parseRange("bogus", clock).key).toBe("30");
  });
});
