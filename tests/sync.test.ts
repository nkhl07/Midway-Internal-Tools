import { beforeEach, describe, expect, it } from "vitest";
import type { AddToSequenceInput } from "@/server/apollo/client";
import { MockApolloClient, type StepOutcome } from "@/server/apollo/mock-client";
import { userActor } from "@/server/audit";
import { claimProspects } from "@/server/dedup/claim";
import { enrollBatch } from "@/server/dedup/enroll";
import { findSuppression } from "@/server/dedup/suppression";
import { setStage } from "@/server/stage";
import { CURSOR } from "@/server/sync/cursor";
import { autoStage, type ProspectFacts } from "@/server/sync/derive";
import { getDirectorySnapshot, syncDirectory } from "@/server/sync/directory";
import { hasOptOutText, mapMessageStatus } from "@/server/sync/messages";
import { syncAll, type SyncOptions } from "@/server/sync/run";
import { endpointLabel, getCreditSnapshot, leadCreditsLeft, syncUsage } from "@/server/sync/usage";
import { prisma, resetDb } from "./helpers/db";
import { makeProspect, makeWorld, stageOf, type World } from "./helpers/factory";

const HOUR = 3_600_000;
const STEP = 72 * HOUR + 60_000; // just past the gap between two sequence steps

let w: World;
let mock: MockApolloClient;
let clock: Date;
/** What happens to each email, by recipient address and step. Default: delivered, nothing else. */
let outcomes: Map<string, StepOutcome>;

beforeEach(async () => {
  await resetDb();
  w = await makeWorld();
  clock = new Date("2026-11-02T15:00:00.000Z");
  outcomes = new Map();
  mock = new MockApolloClient({ now: () => clock, outcome: (c, step) => outcomes.get(`${c.email}:${step}`) ?? {} });
});

const advance = (ms: number) => {
  clock = new Date(clock.getTime() + ms);
};
const sync = (opts: SyncOptions = {}) => syncAll({ prisma, apollo: mock }, { now: clock, ...opts });

type Who = "marcus" | "sofia" | "daniel";
async function enrolled(who: Who = "marcus", sequence: keyof World["seq"] = "founders") {
  const p = await makeProspect();
  const claim = await claimProspects(prisma, { senderUserId: w[who].id, mailboxId: w.mailbox[who].id, sequenceId: w.seq[sequence].id, now: clock }, [p.id]);
  expect(claim.claimed).toEqual([p.id]);
  const { outcomes: result } = await enrollBatch(prisma, mock, { prospectIds: [p.id], senderUserId: w[who].id, now: clock });
  expect(result[0]!.status).toBe("ACTIVE");
  return prisma.prospect.findUniqueOrThrow({ where: { id: p.id } });
}
const messagesFor = (prospectId: string) => prisma.emailMessage.findMany({ where: { prospectId }, orderBy: { stepNumber: "asc" } });

const uiFlags = {
  sequence_active_in_other_campaigns: false, sequence_finished_in_other_campaigns: false, sequence_same_company_in_same_campaign: true,
  sequence_unverified_email: false, sequence_no_email: false, sequence_job_change: false,
} satisfies Partial<AddToSequenceInput>;

describe("every outreach email is recorded", () => {
  it("imports the emails of an enrollment made in the app, step by step", async () => {
    const p = await enrolled();
    const first = await sync();
    expect(first.errors).toEqual([]);
    expect(first.simulatedSends).toBe(1);

    let rows = await messagesFor(p.id);
    expect(rows).toHaveLength(1); // step 2 is three days away; it is recorded once it is nearly due
    expect(rows[0]).toMatchObject({ stepNumber: 1, status: "SENT", senderUserId: w.marcus.id, sequenceId: w.seq.founders.id, toEmailNormalized: p.emailNormalized, fromEmail: w.mailbox.marcus.emailAddress });
    expect(rows[0]!.enrollmentId).not.toBeNull();
    expect(rows[0]!.sentAt).not.toBeNull();
    expect(await stageOf(p.id)).toBe("IN_SEQUENCE");

    // The day before step 2 goes out it shows up as scheduled; a day later as sent.
    advance(STEP - 24 * HOUR);
    await sync();
    rows = await messagesFor(p.id);
    expect(rows.map((m) => [m.stepNumber, m.status])).toEqual([[1, "SENT"], [2, "SCHEDULED"]]);
    expect(rows[1]!.sentAt).toBeNull();

    advance(24 * HOUR);
    await sync();
    rows = await messagesFor(p.id);
    expect(rows.map((m) => [m.stepNumber, m.status])).toEqual([[1, "SENT"], [2, "SENT"]]);
    expect(rows[1]!.sentAt).not.toBeNull();
    expect((await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: p.id } })).currentStep).toBe(3);
  });

  it("imports a sequence that was set up directly in Apollo", async () => {
    // Sofia creates a contact and enrolls it in the Apollo UI. The app never saw this person.
    await mock.asApolloUi(async (ui) => {
      const res = await ui.bulkCreateContacts({ contacts: [{ email: "Dana.Outside@ext.example", first_name: "Dana", last_name: "Outside", organization_name: "Ext" }], run_dedupe: true, owner_id: w.sofia.apolloUserId! });
      await ui.addContactsToSequence({ ...uiFlags, sequence_id: w.seq.ops.apolloSequenceId, contact_ids: [res.created_contacts![0]!.id], send_email_from_email_account_id: w.mailbox.sofia.apolloEmailAccountId, user_id: w.sofia.apolloUserId! });
    });

    const report = await sync();
    expect(report.errors).toEqual([]);
    expect(report.contacts?.imported).toBe(1);

    const p = await prisma.prospect.findUniqueOrThrow({ where: { emailNormalized: "dana.outside@ext.example" }, include: { enrollment: true } });
    expect(p.enrollment).toMatchObject({ source: "APOLLO_UI_IMPORT", senderUserId: w.sofia.id, sequenceId: w.seq.ops.id, mailboxId: w.mailbox.sofia.id });
    expect(p.stage).toBe("IN_SEQUENCE");
    const rows = await messagesFor(p.id);
    expect(rows[0]).toMatchObject({ stepNumber: 1, status: "SENT", senderUserId: w.sofia.id, enrollmentId: p.enrollment!.id });
    // It is flagged for an admin, and nobody can enroll this person through the app.
    expect(await prisma.conflict.findMany()).toMatchObject([{ type: "ENROLLED_OUTSIDE_APP", prospectId: p.id, resolved: false }]);
    const claim = await claimProspects(prisma, { senderUserId: w.marcus.id, mailboxId: w.mailbox.marcus.id, sequenceId: w.seq.founders.id, now: clock }, [p.id]);
    expect(claim.claimed).toEqual([]);
  });

  it("running the sync again changes nothing", async () => {
    const p = await enrolled();
    outcomes.set(`${p.email}:1`, { opens: 2 });
    await sync({ manual: true });
    const before = { messages: await prisma.emailMessage.findMany({ orderBy: { id: "asc" } }), events: await prisma.prospectStageEvent.count(), audit: await prisma.auditEvent.count() };

    const again = await sync({ manual: true });
    expect(again.messages).toMatchObject({ created: 0, updated: 0 });
    expect(again.engagement).toMatchObject({ created: 0, updated: 0 });
    expect(again.stageChanges).toBe(0);
    expect(await prisma.emailMessage.findMany({ orderBy: { id: "asc" } })).toEqual(before.messages);
    expect(await prisma.prospectStageEvent.count()).toBe(before.events);
    expect(await prisma.auditEvent.count()).toBe(before.audit);
  });

  it("the nightly full run picks up emails the 10-minute window missed", async () => {
    const p = await enrolled();
    advance(5 * 24 * HOUR); // worker was off; steps 1 and 2 went out on day 0 and day 3
    await sync();
    // The 10-minute run only looks at yesterday to tomorrow: it sees step 3 coming up, not the two already sent.
    expect((await messagesFor(p.id)).map((m) => [m.stepNumber, m.status])).toEqual([[3, "SCHEDULED"]]);

    const full = await sync({ full: true });
    expect(full.errors).toEqual([]);
    expect((await messagesFor(p.id)).map((m) => [m.stepNumber, m.status])).toEqual([[1, "SENT"], [2, "SENT"], [3, "SCHEDULED"]]);
    expect((await prisma.syncCursor.findUniqueOrThrow({ where: { job: CURSOR.full } })).lastSuccessAt).not.toBeNull();
  });

  it("after downtime the regular window reaches back to the last good sync", async () => {
    const p = await enrolled();
    await sync();
    advance(4 * 24 * HOUR); // step 2 went out a day ago, outside "yesterday to tomorrow" by date
    await sync();
    expect((await messagesFor(p.id)).map((m) => [m.stepNumber, m.status])).toEqual([[1, "SENT"], [2, "SENT"]]);
  });
});

describe("stages follow what Apollo reports", () => {
  it("opened, then replied", async () => {
    const p = await enrolled();
    outcomes.set(`${p.email}:1`, { opens: 2, clicks: 1 });
    outcomes.set(`${p.email}:2`, { opens: 1, reply: "willing_to_meet" });

    await sync();
    expect(await stageOf(p.id)).toBe("OPENED");
    const [first] = await messagesFor(p.id);
    expect(first).toMatchObject({ numOpens: 2, numClicks: 1 });
    expect(first!.openedAt).toEqual(clock); // Apollo gives no open time: stamped when first seen
    expect(first!.clickedAt).toEqual(clock);

    advance(STEP);
    const report = await sync();
    expect(report.stageChanges).toBe(1);
    expect(await stageOf(p.id)).toBe("REPLIED");
    const second = (await messagesFor(p.id))[1]!;
    expect(second.replyClass).toBe("willing_to_meet");
    expect(second.repliedAt).not.toBeNull();
    expect(second.repliedAt!.getTime()).toBeLessThanOrEqual(clock.getTime());
    // Apollo ends the sequence on a reply; no third email exists.
    expect((await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: p.id } })).status).toBe("FINISHED");
    expect(await messagesFor(p.id)).toHaveLength(2);
    // Stage history: every automatic move is recorded.
    const events = await prisma.prospectStageEvent.findMany({ where: { prospectId: p.id }, orderBy: { createdAt: "asc" } });
    expect(events.map((e) => e.toStage)).toEqual(["CLAIMED", "IN_SEQUENCE", "OPENED", "REPLIED"]);
    expect(events.at(-1)).toMatchObject({ actorType: "SYSTEM" });
  });

  it("a bounce suppresses the address", async () => {
    const p = await enrolled();
    outcomes.set(`${p.email}:1`, { bounce: true });
    const report = await sync();
    expect(report.suppressed).toBe(1);
    expect(await stageOf(p.id)).toBe("BOUNCED");
    expect(await findSuppression(prisma, p.email)).toMatchObject({ type: "EMAIL", reason: "BOUNCED", value: p.emailNormalized });
    expect((await messagesFor(p.id))[0]).toMatchObject({ status: "BOUNCED" });
    expect(await prisma.auditEvent.count({ where: { action: "SUPPRESSION_ADDED", actorType: "SYSTEM" } })).toBe(1);
  });

  it("an unsubscribe suppresses the address", async () => {
    const p = await enrolled();
    outcomes.set(`${p.email}:1`, { opens: 1, unsubscribe: true });
    await sync();
    expect(await stageOf(p.id)).toBe("UNSUBSCRIBED");
    expect(await findSuppression(prisma, p.email)).toMatchObject({ reason: "UNSUBSCRIBED" });
  });

  it("a 'not interested' reply suppresses the address", async () => {
    const p = await enrolled();
    outcomes.set(`${p.email}:1`, { opens: 1, reply: "not_interested" });
    await sync();
    expect(await stageOf(p.id)).toBe("NOT_INTERESTED");
    expect(await findSuppression(prisma, p.email)).toMatchObject({ reason: "NOT_INTERESTED" });
  });

  it("a sequence that runs out without a reply ends as 'finished, no reply'", async () => {
    const p = await enrolled();
    for (let i = 0; i < 3; i++) {
      await sync();
      advance(STEP);
    }
    await sync();
    expect((await messagesFor(p.id)).map((m) => m.status)).toEqual(["SENT", "SENT", "SENT"]);
    expect((await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: p.id } })).status).toBe("FINISHED");
    expect(await stageOf(p.id)).toBe("FINISHED_NO_REPLY");
  });

  it("never overwrites a stage a member set by hand, but still suppresses", async () => {
    const p = await enrolled();
    outcomes.set(`${p.email}:1`, { opens: 1, reply: "willing_to_meet" });
    await sync();
    expect(await stageOf(p.id)).toBe("REPLIED");
    await prisma.$transaction((tx) => setStage(tx, p.id, "MEETING_BOOKED", userActor(w.marcus.id), "call on Friday"));

    // Later the person unsubscribes in Apollo.
    const contact = mock.findContactByEmail(p.email!)!;
    (contact as { email_unsubscribed: boolean }).email_unsubscribed = true;
    (contact as { updated_at: string }).updated_at = new Date(clock.getTime() + HOUR).toISOString();
    advance(2 * HOUR);
    const report = await sync();
    expect(report.suppressed).toBe(1);
    expect(await stageOf(p.id)).toBe("MEETING_BOOKED");
    expect(await findSuppression(prisma, p.email)).toMatchObject({ reason: "UNSUBSCRIBED" });
  });
});

describe("reconciliation during sync", () => {
  it("catches a planted duplicate: the same person in a second sequence from another sender", async () => {
    const p = await enrolled("marcus", "founders");
    await mock.asApolloUi((ui) =>
      ui.addContactsToSequence({ ...uiFlags, sequence_active_in_other_campaigns: true, sequence_id: w.seq.ops.apolloSequenceId, contact_ids: [p.apolloContactId!], send_email_from_email_account_id: w.mailbox.sofia.apolloEmailAccountId, user_id: w.sofia.apolloUserId! }),
    );

    const report = await sync();
    expect(report.errors).toEqual([]);
    expect(report.conflictsFiled).toBe(2);
    const conflicts = await prisma.conflict.findMany({ orderBy: { dedupeKey: "asc" } });
    // Once from the contact's sequence memberships, once from the emails themselves.
    expect(conflicts.map((c) => [c.type, c.dedupeKey.split(":")[0], c.prospectId])).toEqual([
      ["DUPLICATE_RECIPIENT", "dup", p.id],
      ["DUPLICATE_RECIPIENT", "dupmsg", p.id],
    ]);
    // Both emails are on record, each against its own sequence and sender.
    const rows = await prisma.emailMessage.findMany({ where: { toEmailNormalized: p.emailNormalized!, status: "SENT" }, orderBy: { senderUserId: "asc" } });
    expect(new Set(rows.map((m) => m.sequenceId))).toEqual(new Set([w.seq.founders.id, w.seq.ops.id]));
    expect(new Set(rows.map((m) => m.senderUserId))).toEqual(new Set([w.marcus.id, w.sofia.id]));
    // Our own record still holds one enrollment, the original.
    expect(await prisma.enrollment.count({ where: { prospectId: p.id } })).toBe(1);

    const again = await sync();
    expect(again.conflictsFiled).toBe(0);
    expect(await prisma.conflict.count()).toBe(2);
  });

  it("only re-reads contacts that changed since the last run", async () => {
    await enrolled();
    const first = await sync();
    expect(first.contacts).toMatchObject({ seen: 1, inSequences: 1, truncated: false });

    advance(2 * HOUR);
    await enrolled("sofia", "ops");
    const second = await sync();
    expect(second.contacts).toMatchObject({ seen: 2 }); // the new contact, plus the one at the old cursor

    advance(2 * HOUR); // nothing is due, nobody changed
    const third = await sync();
    expect(third.contacts).toMatchObject({ seen: 1, pages: 1 }); // stops as soon as it reaches contacts older than the cursor
  });

  it("one failing step is reported and the others still run", async () => {
    const p = await enrolled();
    mock.failNext("searchEmailerMessages", new Error("Apollo is having a moment"));
    const report = await sync();
    expect(report.errors).toEqual([{ step: "emails", error: "Apollo is having a moment" }]);
    expect(report.contacts?.seen).toBe(1);
    expect(report.sequences?.seen).toBe(4);
    const cursor = await prisma.syncCursor.findUniqueOrThrow({ where: { job: CURSOR.all } });
    expect(cursor.lastSuccessAt).toBeNull();
    expect(cursor.lastError).toMatch(/emails: Apollo is having a moment/);

    // The next run catches up.
    const next = await sync();
    expect(next.errors).toEqual([]);
    expect(await messagesFor(p.id)).toHaveLength(1);
    expect((await prisma.syncCursor.findUniqueOrThrow({ where: { job: CURSOR.all } })).lastError).toBeNull();
  });

  it("stops paging at its budget and says the run was cut short", async () => {
    for (let i = 0; i < 3; i++) await enrolled();
    const report = await sync({ limits: { contactsMaxPages: 0 } });
    expect(report.contacts).toMatchObject({ truncated: true, pages: 0 });
    expect(report.truncated).toBe(true);
    // A cut-short pass does not move the cursor, so nothing is skipped next time.
    expect(await prisma.syncCursor.findUnique({ where: { job: CURSOR.contacts } })).toBeNull();
  });
});

describe("compliance: opt-out wording", () => {
  it("flags a sequence whose sent emails carry no opt-out line", async () => {
    await enrolled("marcus", "founders");
    await enrolled("daniel", "directors"); // the fixture's "Growth-stage directors" template has no opt-out line
    const report = await sync();
    expect(report.optOutMissing).toEqual(["Growth-stage directors"]);
    const seqs = await prisma.sequence.findMany({ orderBy: { name: "asc" } });
    expect(Object.fromEntries(seqs.map((s) => [s.name, s.hasOptOutText]))).toEqual({
      "Growth-stage directors": false,
      "Old pilot (archived)": null, // nothing sent, nothing to check
      "Seed-stage founders: intro": true,
      "Series A ops leaders": null,
    });
  });

  it("recognises common opt-out wording", () => {
    expect(hasOptOutText('If you\'d rather not hear from us, reply "unsubscribe".')).toBe(true);
    expect(hasOptOutText("Not relevant? Let me know and I'll take you off my list.")).toBe(true);
    expect(hasOptOutText("To opt out of future emails, click here.")).toBe(true);
    expect(hasOptOutText("Would a 15-minute call be useful?")).toBe(false);
    expect(hasOptOutText(null)).toBe(false);
  });
});

describe("sequences, members and usage", () => {
  it("mirrors sequences, including ones archived in Apollo", async () => {
    await prisma.sequence.deleteMany();
    const report = await sync();
    expect(report.sequences).toEqual({ seen: 4, created: 4 });
    const archived = await prisma.sequence.findUniqueOrThrow({ where: { apolloSequenceId: w.seq.archived.apolloSequenceId } });
    expect(archived).toMatchObject({ archived: true, active: false, numSteps: 2 });
  });

  it("matches members to Apollo users by email and adds their mailboxes", async () => {
    await prisma.mailbox.deleteMany();
    await prisma.user.updateMany({ data: { apolloUserId: null } });
    // An admin had already switched one mapping by hand: Daniel uses a different Apollo user id.
    await prisma.user.update({ where: { id: w.daniel.id }, data: { apolloUserId: "set-by-admin" } });

    const stats = await syncDirectory({ prisma, apollo: mock }, clock);
    expect(stats.membersMatched).toBe(3);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: w.marcus.id } })).apolloUserId).toBe(w.marcus.apolloUserId);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: w.daniel.id } })).apolloUserId).toBe("set-by-admin");
    const boxes = await prisma.mailbox.findMany({ where: { userId: w.marcus.id }, orderBy: { emailAddress: "asc" } });
    expect(boxes.map((b) => b.emailAddress)).toEqual(["marcus.lee@midway.test", "marcus@outreach.midway.test"]);
    expect(boxes[0]!.dailyNewContactCap).toBe(40);
    expect(await prisma.mailbox.count({ where: { userId: w.daniel.id } })).toBe(0); // unmapped: left for the admin page
    const snapshot = await getDirectorySnapshot(prisma);
    expect(snapshot!.users.length).toBeGreaterThanOrEqual(4);
    expect(snapshot!.emailAccounts.some((a) => a.email === "daniel.okafor@midway.test")).toBe(true);

    // Running it again adds nothing and keeps an admin's cap.
    await prisma.mailbox.update({ where: { id: boxes[0]!.id }, data: { dailyNewContactCap: 15 } });
    const again = await syncDirectory({ prisma, apollo: mock }, clock);
    expect(again).toMatchObject({ membersMatched: 0, mailboxesAdded: 0 });
    expect((await prisma.mailbox.findUniqueOrThrow({ where: { id: boxes[0]!.id } })).dailyNewContactCap).toBe(15);
  });

  it("stores Apollo's usage and credit numbers", async () => {
    await mock.searchPeople({ per_page: 1 });
    const stats = await syncUsage({ prisma, apollo: mock }, clock);
    expect(stats.endpoints).toBeGreaterThan(3);
    const row = await prisma.apiUsageSnapshot.findUniqueOrThrow({ where: { endpoint: "mixed_people/api_search" } });
    expect(row.day).toMatchObject({ limit: 2000, consumed: 1 });
    const credits = await getCreditSnapshot(prisma);
    expect(leadCreditsLeft(credits)).toBe(10_000);
    expect(endpointLabel('["api/v1/contacts", "search"]')).toBe("contacts/search");
    expect(endpointLabel("plain")).toBe("plain");
  });
});

describe("pure rules", () => {
  const none: ProspectFacts = { bounced: false, unsubscribed: false, notInterested: false, replied: false, opened: false, inSequence: true, ended: false };
  it("automatic stage moves", () => {
    expect(autoStage("IN_SEQUENCE", none)).toBeNull();
    expect(autoStage("IN_SEQUENCE", { ...none, opened: true })).toBe("OPENED");
    expect(autoStage("OPENED", { ...none, opened: true, replied: true })).toBe("REPLIED");
    expect(autoStage("OPENED", { ...none, opened: true, ended: true })).toBe("FINISHED_NO_REPLY");
    expect(autoStage("FINISHED_NO_REPLY", { ...none, opened: true, ended: true })).toBeNull();
    expect(autoStage("FINISHED_NO_REPLY", { ...none, ended: true, replied: true })).toBe("REPLIED"); // a late reply
    expect(autoStage("REPLIED", { ...none, replied: true, ended: true })).toBeNull();
    expect(autoStage("REPLIED", { ...none, replied: true, notInterested: true })).toBe("NOT_INTERESTED");
    expect(autoStage("IN_SEQUENCE", { ...none, bounced: true, ended: true })).toBe("BOUNCED");
    expect(autoStage("OPENED", { ...none, unsubscribed: true, replied: true })).toBe("UNSUBSCRIBED");
    // Emails found for someone the app thought was untouched.
    expect(autoStage("READY", { ...none, ended: true })).toBe("FINISHED_NO_REPLY");
    expect(autoStage("READY", { ...none, inSequence: false })).toBeNull();
  });
  it("never touches manual or exit stages", () => {
    const loud: ProspectFacts = { ...none, bounced: true, unsubscribed: true, notInterested: true, replied: true, opened: true, ended: true };
    for (const stage of ["INTERESTED", "MEETING_BOOKED", "PROPOSAL_SENT", "WON", "LOST", "BOUNCED", "UNSUBSCRIBED", "NOT_INTERESTED", "DO_NOT_CONTACT"] as const) {
      expect(autoStage(stage, loud)).toBeNull();
    }
  });
  it("maps Apollo message statuses", () => {
    const base = { status: null, bounce: false, spam_blocked: false, completed_at: null, not_sent_reason: null, failed_at: null };
    expect(mapMessageStatus({ ...base, status: "completed", completed_at: "2026-11-02T15:00:00Z" })).toBe("SENT");
    expect(mapMessageStatus({ ...base, status: "completed", bounce: true })).toBe("BOUNCED");
    expect(mapMessageStatus({ ...base, status: "completed", spam_blocked: true })).toBe("SPAM_BLOCKED");
    expect(mapMessageStatus({ ...base, status: "scheduled" })).toBe("SCHEDULED");
    expect(mapMessageStatus({ ...base, status: "drafted" })).toBe("DRAFTED");
    expect(mapMessageStatus({ ...base, status: "failed" })).toBe("FAILED");
    expect(mapMessageStatus({ ...base, status: "scheduled", not_sent_reason: "email_unverified" })).toBe("SCHEDULED");
    expect(mapMessageStatus({ ...base, status: "something_new", not_sent_reason: "email_unverified" })).toBe("NOT_SENT");
    expect(mapMessageStatus({ ...base, status: "something_new" })).toBe("UNKNOWN");
  });
});
