import { beforeEach, describe, expect, it } from "vitest";
import type { ProspectStage } from "@/generated/prisma/client";
import { canMoveManually, manualTargets, suppressesOnEntry } from "@/lib/stage-rules";
import { STAGE_ORDER } from "@/lib/stages";
import { MockApolloClient } from "@/server/apollo/mock-client";
import { claimProspects } from "@/server/dedup/claim";
import { enrollBatch } from "@/server/dedup/enroll";
import { findSuppression } from "@/server/dedup/suppression";
import { runStop } from "@/server/jobs/enroll";
import { EMAIL_SORTS, emailWhere, parseEmailFilters } from "@/server/pipeline/emails-query";
import { EMAIL_EXPORT_HEADERS, exportEmails, exportProspects, PROSPECT_EXPORT_HEADERS } from "@/server/pipeline/export";
import { changeStageManually, saveNote } from "@/server/pipeline/manual-stage";
import { parsePage, parseProspectFilters, parseSort, PROSPECT_SORTS, prospectWhere, withParams } from "@/server/pipeline/query";
import { syncAll } from "@/server/sync/run";
import { prisma, resetDb } from "./helpers/db";
import { makeCompany, makeProspect, makeWorld, stageOf, type World } from "./helpers/factory";

let w: World;
let mock: MockApolloClient;
let clock: Date;
beforeEach(async () => {
  await resetDb();
  w = await makeWorld();
  clock = new Date("2026-11-02T15:00:00.000Z");
  mock = new MockApolloClient({ now: () => clock, outcome: () => ({}) });
});

/** A prospect owned by Marcus in the given stage (as if he had emailed them). */
async function owned(stage: ProspectStage = "REPLIED") {
  const p = await makeProspect({ stage: "READY" });
  return prisma.prospect.update({ where: { id: p.id }, data: { stage, ownerUserId: w.marcus.id } });
}

const DAY = 24 * 3_600_000;
const sync = () => syncAll({ prisma, apollo: mock }, { now: clock });

/**
 * A prospect Marcus has enrolled through the real claim and enroll path. Two days
 * later step 1 has been sent and step 2 is on record as scheduled.
 */
async function enrolled() {
  const p = await makeProspect();
  await claimProspects(prisma, { senderUserId: w.marcus.id, mailboxId: w.mailbox.marcus.id, sequenceId: w.seq.founders.id, now: clock }, [p.id]);
  const { outcomes } = await enrollBatch(prisma, mock, { prospectIds: [p.id], senderUserId: w.marcus.id, now: clock });
  expect(outcomes[0]!.status).toBe("ACTIVE");
  await sync();
  clock = new Date(clock.getTime() + 2 * DAY + 3_600_000);
  await sync();
  const statuses = (await prisma.emailMessage.findMany({ where: { prospectId: p.id }, orderBy: { stepNumber: "asc" } })).map((m) => m.status);
  expect(statuses).toEqual(["SENT", "SCHEDULED"]);
  return prisma.prospect.findUniqueOrThrow({ where: { id: p.id } });
}

describe("which stages can be set by hand", () => {
  it("only the stages after a reply, and only once the person has been contacted", () => {
    expect(manualTargets("REPLIED")).toEqual(["INTERESTED", "MEETING_BOOKED", "PROPOSAL_SENT", "WON", "LOST", "NOT_INTERESTED", "DO_NOT_CONTACT"]);
    expect(manualTargets("IN_SEQUENCE")).toContain("INTERESTED");
    // Before any email has gone out, the only thing a person can do is block the contact.
    for (const from of ["SOURCED", "READY", "CLAIMED", "UNREACHABLE"] as const) expect(manualTargets(from)).toEqual(["DO_NOT_CONTACT"]);
  });

  it("never lets a person set a stage the sync owns", () => {
    for (const from of STAGE_ORDER) {
      for (const to of ["SOURCED", "READY", "CLAIMED", "IN_SEQUENCE", "OPENED", "REPLIED", "BOUNCED", "UNSUBSCRIBED", "FINISHED_NO_REPLY", "UNREACHABLE"] as const) {
        expect(canMoveManually(from, to)).toBe(false);
      }
      expect(canMoveManually(from, from)).toBe(false);
    }
  });

  it("deals can move in any direction, e.g. a lost deal that comes back", () => {
    expect(canMoveManually("LOST", "INTERESTED")).toBe(true);
    expect(canMoveManually("WON", "PROPOSAL_SENT")).toBe(true);
    expect(canMoveManually("FINISHED_NO_REPLY", "INTERESTED")).toBe(true);
    expect(suppressesOnEntry("NOT_INTERESTED")).toBe(true);
    expect(suppressesOnEntry("LOST")).toBe(false);
  });
});

describe("moving a prospect by hand", () => {
  it("records the move in the stage history and the audit log", async () => {
    const p = await owned("REPLIED");
    const r = await changeStageManually(prisma, { prospectId: p.id, to: "MEETING_BOOKED", userId: w.marcus.id, isAdmin: false, reason: "Call on Thursday" });
    expect(r).toMatchObject({ ok: true, stopSequence: false });
    expect(await stageOf(p.id)).toBe("MEETING_BOOKED");

    const events = await prisma.prospectStageEvent.findMany({ where: { prospectId: p.id } });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ fromStage: "REPLIED", toStage: "MEETING_BOOKED", actorType: "USER", actorUserId: w.marcus.id, reason: "Call on Thursday" });
    const audits = await prisma.auditEvent.findMany({ where: { entityId: p.id, action: "STAGE_CHANGED" } });
    expect(audits).toHaveLength(1);
    expect(audits[0]!.actorUserId).toBe(w.marcus.id);
  });

  it("only the owner or an admin may move a prospect", async () => {
    const p = await owned("REPLIED");
    const other = await changeStageManually(prisma, { prospectId: p.id, to: "INTERESTED", userId: w.sofia.id, isAdmin: false });
    expect(other.ok).toBe(false);
    expect(await stageOf(p.id)).toBe("REPLIED");

    const admin = await changeStageManually(prisma, { prospectId: p.id, to: "INTERESTED", userId: w.admin.id, isAdmin: true });
    expect(admin.ok).toBe(true);
    expect(await stageOf(p.id)).toBe("INTERESTED");
  });

  it("refuses a move the rules don't allow", async () => {
    const ready = await owned("READY");
    const r = await changeStageManually(prisma, { prospectId: ready.id, to: "WON", userId: w.marcus.id, isAdmin: false });
    expect(r.ok).toBe(false);
    expect(await stageOf(ready.id)).toBe("READY");

    const replied = await owned("REPLIED");
    const auto = await changeStageManually(prisma, { prospectId: replied.id, to: "OPENED", userId: w.marcus.id, isAdmin: false });
    expect(auto.ok).toBe(false);
    const same = await changeStageManually(prisma, { prospectId: replied.id, to: "REPLIED", userId: w.marcus.id, isAdmin: false });
    expect(same.ok).toBe(false);
    expect(await prisma.prospectStageEvent.count()).toBe(0);
  });

  it("'not interested' puts the address on the suppression list, which blocks any later enrollment", async () => {
    const p = await owned("REPLIED");
    const r = await changeStageManually(prisma, { prospectId: p.id, to: "NOT_INTERESTED", userId: w.marcus.id, isAdmin: false });
    expect(r.ok).toBe(true);
    const hit = await findSuppression(prisma, p.email);
    expect(hit).toMatchObject({ type: "EMAIL", reason: "NOT_INTERESTED", addedByUserId: w.marcus.id });

    // Even if the prospect were put back in the pool, nobody could claim or enroll them.
    await prisma.prospect.update({ where: { id: p.id }, data: { stage: "READY", ownerUserId: null } });
    const claim = await claimProspects(prisma, { senderUserId: w.sofia.id, mailboxId: w.mailbox.sofia.id, sequenceId: w.seq.founders.id, now: clock }, [p.id]);
    expect(claim.claimed).toEqual([]);
    expect(claim.rejected[0]).toMatchObject({ prospectId: p.id, code: "SUPPRESSED" });
  });

  it("'do not contact' works from any stage and suppresses", async () => {
    const p = await owned("READY");
    const r = await changeStageManually(prisma, { prospectId: p.id, to: "DO_NOT_CONTACT", userId: w.marcus.id, isAdmin: false });
    expect(r.ok).toBe(true);
    expect(await stageOf(p.id)).toBe("DO_NOT_CONTACT");
    expect(await findSuppression(prisma, p.email)).toMatchObject({ reason: "MANUAL" });
  });

  it("asks for the running sequence to be stopped, and the stop keeps the hand-set stage", async () => {
    const p = await enrolled();
    expect(await stageOf(p.id)).toBe("IN_SEQUENCE");
    const r = await changeStageManually(prisma, { prospectId: p.id, to: "INTERESTED", userId: w.marcus.id, isAdmin: false });
    expect(r).toMatchObject({ ok: true, stopSequence: true });

    await runStop({ prisma, apollo: mock }, { prospectId: p.id, userId: w.marcus.id });
    const e = await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: p.id } });
    expect(e.status).toBe("STOPPED");
    expect(await stageOf(p.id)).toBe("INTERESTED");

    // The follow-up that will now never go out no longer shows as scheduled.
    const statuses = async () => (await prisma.emailMessage.findMany({ where: { prospectId: p.id }, orderBy: { stepNumber: "asc" } })).map((m) => m.status);
    expect(await statuses()).toEqual(["SENT", "NOT_SENT"]);

    // A later sync leaves both the stage and the closed email alone.
    clock = new Date(clock.getTime() + 4 * DAY);
    const report = await sync();
    expect(report.errors).toEqual([]);
    expect(await stageOf(p.id)).toBe("INTERESTED");
    expect(await statuses()).toEqual(["SENT", "NOT_SENT"]);
  });

  it("a contact stopped in Apollo's own UI: the email Apollo cancelled stops showing as scheduled", async () => {
    const p = await enrolled();
    const seq = await prisma.sequence.findUniqueOrThrow({ where: { id: w.seq.founders.id } });
    await mock.removeOrStopContacts({ emailer_campaign_ids: [seq.apolloSequenceId], contact_ids: [p.apolloContactId!], mode: "stop" });

    // The next day it is not yet overdue, so nothing is assumed.
    clock = new Date(clock.getTime() + DAY);
    await sync();
    expect((await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: p.id } })).status).toBe("PAUSED");
    expect(await prisma.emailMessage.count({ where: { prospectId: p.id, status: "SCHEDULED" } })).toBe(1);

    // Days past its due time and still absent from Apollo's list: it was cancelled.
    clock = new Date(clock.getTime() + 4 * DAY);
    await sync();
    const closed = await prisma.emailMessage.findMany({ where: { prospectId: p.id, status: "NOT_SENT" } });
    expect(closed).toHaveLength(1);
    expect(closed[0]!.stepNumber).toBe(2);
    expect(await prisma.emailMessage.count({ where: { prospectId: p.id, status: "SCHEDULED" } })).toBe(0);
  });

  it("saves notes and records that they changed", async () => {
    const p = await owned("REPLIED");
    await saveNote(prisma, { prospectId: p.id, notes: "  Wants a deck by Friday.  ", userId: w.sofia.id });
    expect((await prisma.prospect.findUniqueOrThrow({ where: { id: p.id } })).notes).toBe("Wants a deck by Friday.");
    expect(await prisma.auditEvent.count({ where: { entityId: p.id, action: "NOTE_UPDATED", actorUserId: w.sofia.id } })).toBe(1);
    await saveNote(prisma, { prospectId: p.id, notes: "   ", userId: w.sofia.id });
    expect((await prisma.prospect.findUniqueOrThrow({ where: { id: p.id } })).notes).toBeNull();
  });
});

describe("pipeline filters", () => {
  it("reads filters from the URL and ignores junk", () => {
    expect(parseProspectFilters({ q: "  acme ", owner: "me", size: "HUGE", stage: "WON,NOPE,LOST", sequence: ["s1", "s2"] })).toEqual({
      q: "acme", owner: "me", sequenceId: "s1", size: "", stages: ["WON", "LOST"],
    });
    expect(parseSort({ sort: "drop table", dir: "desc" }, ["name", "changed"], { id: "changed", desc: true })).toEqual({ id: "changed", desc: true });
    expect(parseSort({ sort: "name" }, ["name", "changed"], { id: "changed", desc: true })).toEqual({ id: "name", desc: false });
    expect(parsePage({ page: "-3" })).toBe(1);
    expect(parsePage({ page: "4" })).toBe(4);
    expect(parsePage({ page: "abc" })).toBe(1);
  });

  it("builds links that keep the other filters", () => {
    expect(withParams({ q: "acme", page: "3", view: "table" }, { page: null, sort: "name" })).toBe("?q=acme&view=table&sort=name");
    expect(withParams({}, { page: null })).toBe("");
  });

  it("filters by owner, stage, size and search text", async () => {
    const small = await makeCompany({ name: "Northwind Labs", sizeBucket: "SMALL" });
    const large = await makeCompany({ name: "Bigco Systems", sizeBucket: "LARGE", employeeCount: 900 });
    const a = await makeProspect({ company: small, stage: "REPLIED", firstName: "Ana" });
    const b = await makeProspect({ company: large, stage: "WON", firstName: "Ben" });
    const c = await makeProspect({ company: large, stage: "READY", firstName: "Cy" });
    await prisma.prospect.update({ where: { id: a.id }, data: { ownerUserId: w.marcus.id } });
    await prisma.prospect.update({ where: { id: b.id }, data: { ownerUserId: w.sofia.id } });

    const ids = async (sp: Record<string, string>, me = w.marcus.id) =>
      (await prisma.prospect.findMany({ where: prospectWhere(parseProspectFilters(sp), me), orderBy: PROSPECT_SORTS.name("asc") })).map((p) => p.id);

    expect(await ids({})).toEqual([a.id, b.id, c.id]);
    expect(await ids({ owner: "me" })).toEqual([a.id]);
    expect(await ids({ owner: "me" }, w.sofia.id)).toEqual([b.id]);
    expect(await ids({ owner: "none" })).toEqual([c.id]);
    expect(await ids({ owner: w.sofia.id })).toEqual([b.id]);
    expect(await ids({ size: "LARGE" })).toEqual([b.id, c.id]);
    expect(await ids({ stage: "WON,READY" })).toEqual([b.id, c.id]);
    expect(await ids({ q: "northwind" })).toEqual([a.id]);
    expect(await ids({ q: "BEN" })).toEqual([b.id]);
    expect(await ids({ q: "bigco", stage: "WON" })).toEqual([b.id]);
    // The board ignores a stage filter left over from the table.
    const board = await prisma.prospect.count({ where: prospectWhere(parseProspectFilters({ stage: "WON" }), w.marcus.id, { ignoreStage: true }) });
    expect(board).toBe(3);
  });
});

describe("CSV exports", () => {
  it("exports every prospect that matches, in the chosen order, one cell per header", async () => {
    const co = await makeCompany({ name: "Northwind Labs" });
    await makeProspect({ company: co, stage: "WON", firstName: "Zed", lastName: "Young" });
    await makeProspect({ company: co, stage: "WON", firstName: "Amy", lastName: "Adams" });
    await makeProspect({ stage: "READY" });

    const rows = await exportProspects(prisma, prospectWhere(parseProspectFilters({ stage: "WON" }), w.marcus.id), PROSPECT_SORTS.name("asc"));
    expect(rows.map((r) => r[0])).toEqual(["Amy Adams", "Zed Young"]);
    for (const r of rows) expect(r).toHaveLength(PROSPECT_EXPORT_HEADERS.length);
    expect(rows[0]![PROSPECT_EXPORT_HEADERS.indexOf("Company")]).toBe("Northwind Labs");
    expect(rows[0]![PROSPECT_EXPORT_HEADERS.indexOf("Stage")]).toBe("Won");
  });

  it("exports emails with the same filters as the emails page", async () => {
    const p = await enrolled();
    const all = await exportEmails(prisma, emailWhere(parseEmailFilters({}), w.marcus.id), EMAIL_SORTS.when("desc"));
    expect(all).toHaveLength(2);
    for (const r of all) expect(r).toHaveLength(EMAIL_EXPORT_HEADERS.length);
    expect(all.every((r) => r[0] === p.email)).toBe(true);

    const sent = await exportEmails(prisma, emailWhere(parseEmailFilters({ status: "SENT" }), w.marcus.id), EMAIL_SORTS.when("desc"));
    expect(sent).toHaveLength(1);
    expect(sent[0]![EMAIL_EXPORT_HEADERS.indexOf("Step")]).toBe(1);

    const mine = await exportEmails(prisma, emailWhere(parseEmailFilters({ sender: "me" }), w.sofia.id), EMAIL_SORTS.when("desc"));
    expect(mine).toHaveLength(0);
    const replied = await exportEmails(prisma, emailWhere(parseEmailFilters({ engagement: "replied" }), w.marcus.id), EMAIL_SORTS.when("desc"));
    expect(replied).toHaveLength(0);
    const unopened = await exportEmails(prisma, emailWhere(parseEmailFilters({ engagement: "unopened", prospect: p.id }), w.marcus.id), EMAIL_SORTS.to("asc"));
    expect(unopened).toHaveLength(1);
    // Junk filter values are ignored rather than trusted.
    expect(parseEmailFilters({ status: "EXPLODED", engagement: "x" })).toMatchObject({ status: "", engagement: "" });
  });
});
