import { beforeEach, describe, expect, it } from "vitest";
import { ApolloApiError, type AddToSequenceInput, type ApolloClient } from "@/server/apollo/client";
import { wrapDryRun } from "@/server/apollo/dry-run-client";
import { MockApolloClient } from "@/server/apollo/mock-client";
import { SYSTEM } from "@/server/audit";
import { claimProspects } from "@/server/dedup/claim";
import { enrollBatch, recoverPendingEnrollments, releaseFailedEnrollment } from "@/server/dedup/enroll";
import { addSuppression } from "@/server/dedup/suppression";
import { prisma, resetDb } from "./helpers/db";
import { makeCompany, makeProspect, makeReadyPool, makeWorld, stageOf, type World } from "./helpers/factory";

let w: World;
let mock: MockApolloClient;
beforeEach(async () => {
  await resetDb();
  w = await makeWorld();
  mock = new MockApolloClient();
});

const ctx = (who: "marcus" | "sofia", sequence: keyof World["seq"] = "founders") => ({
  senderUserId: w[who].id,
  mailboxId: w.mailbox[who].id,
  sequenceId: w.seq[sequence].id,
});

async function claimed(who: "marcus" | "sofia", n: number, sequence: keyof World["seq"] = "founders") {
  const pool = await makeReadyPool(n);
  const r = await claimProspects(prisma, ctx(who, sequence), pool.map((p) => p.id));
  expect(r.claimed).toHaveLength(n);
  return pool;
}

/** Every contact id that was sent to Apollo's add-to-sequence endpoint, across all calls. */
function enrolledContactIds(m: MockApolloClient): string[] {
  return m.calls.filter((c) => c.method === "addContactsToSequence").flatMap((c) => (c.args as AddToSequenceInput).contact_ids);
}

/** Apollo does the work, but the response never arrives. */
function lostResponse(m: MockApolloClient): ApolloClient {
  return new Proxy(m, {
    get(target, prop) {
      if (prop === "addContactsToSequence") {
        return async (input: AddToSequenceInput) => {
          await target.addContactsToSequence(input);
          throw new Error("socket hang up");
        };
      }
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }) as ApolloClient;
}

describe("enroll: happy path", () => {
  it("creates the contact, enrolls with every 'enroll anyway' flag off, and records it", async () => {
    const [p] = await claimed("marcus", 1);
    const { outcomes, batchId } = await enrollBatch(prisma, mock, { prospectIds: [p!.id], senderUserId: w.marcus.id });
    expect(outcomes).toEqual([{ prospectId: p!.id, status: "ACTIVE", enrollmentId: expect.any(String) }]);

    const create = mock.calls.find((c) => c.method === "bulkCreateContacts")!.args as { run_dedupe: boolean; owner_id: string };
    expect(create.run_dedupe).toBe(true);
    expect(create.owner_id).toBe(w.marcus.apolloUserId);
    const add = mock.calls.find((c) => c.method === "addContactsToSequence")!.args as AddToSequenceInput;
    expect(add).toMatchObject({
      sequence_id: w.seq.founders.apolloSequenceId,
      send_email_from_email_account_id: w.mailbox.marcus.apolloEmailAccountId,
      user_id: w.marcus.apolloUserId,
      sequence_active_in_other_campaigns: false,
      sequence_finished_in_other_campaigns: false,
      sequence_unverified_email: false,
      sequence_no_email: false,
      sequence_job_change: false,
    });

    const row = await prisma.prospect.findUniqueOrThrow({ where: { id: p!.id }, include: { enrollment: true, company: true } });
    expect(row.stage).toBe("IN_SEQUENCE");
    expect(row.apolloContactId).toBe(mock.findContactByEmail(row.email!)!.id);
    expect(row.enrollment).toMatchObject({ status: "ACTIVE", source: "APP", batchId, senderUserId: w.marcus.id, mailboxId: w.mailbox.marcus.id, apolloStatus: "active" });
    expect(row.company!.ownerUserId).toBe(w.marcus.id); // first to enroll owns the company
    const actions = (await prisma.auditEvent.findMany({ where: { entityId: row.enrollment!.id } })).map((a) => a.action).sort();
    expect(actions).toEqual(["ENROLLMENT_ACTIVATED", "ENROLLMENT_CREATED"]);
  });

  it("only the member who claimed a prospect can enroll it", async () => {
    const [p] = await claimed("marcus", 1);
    const { outcomes } = await enrollBatch(prisma, mock, { prospectIds: [p!.id], senderUserId: w.sofia.id });
    expect(outcomes[0]).toMatchObject({ status: "REJECTED", code: "NOT_OWNER" });
    expect(mock.calls).toHaveLength(0);
  });

  it("after the first enrollment, the company belongs to that member", async () => {
    const company = await makeCompany();
    const p1 = await makeProspect({ company });
    const p2 = await makeProspect({ company });
    await claimProspects(prisma, ctx("marcus"), [p1.id]);
    await enrollBatch(prisma, mock, { prospectIds: [p1.id], senderUserId: w.marcus.id });
    const r = await claimProspects(prisma, ctx("sofia"), [p2.id]);
    expect(r.rejected[0]!.code).toBe("COMPANY_OWNED_BY_OTHER");
  });
});

describe("enroll: two jobs for the same prospect", () => {
  it("make exactly one Apollo enrollment call for it", async () => {
    for (let i = 1; i <= 6; i++) {
      const [p] = await claimed("marcus", 1);
      const [a, b] = await Promise.all([
        enrollBatch(prisma, mock, { prospectIds: [p!.id], senderUserId: w.marcus.id }),
        enrollBatch(prisma, mock, { prospectIds: [p!.id], senderUserId: w.marcus.id }),
      ]);
      expect(mock.callCount("addContactsToSequence")).toBe(i);
      expect(enrolledContactIds(mock)).toHaveLength(i);
      const statuses = [a.outcomes[0]!.status, b.outcomes[0]!.status].sort();
      expect(statuses).toEqual(["ACTIVE", "REJECTED"]);
      expect(await prisma.enrollment.count({ where: { prospectId: p!.id } })).toBe(1);
      expect(mock.contacts).toHaveLength(i);
      expect(mock.messages.filter((x) => x.status === "scheduled")).toHaveLength(i); // one first-step email queued each
    }
  });

  it("overlapping batches: every contact reaches Apollo once", async () => {
    const pool = await claimed("marcus", 8);
    const ids = pool.map((p) => p.id);
    await Promise.all([
      enrollBatch(prisma, mock, { prospectIds: ids.slice(0, 6), senderUserId: w.marcus.id }),
      enrollBatch(prisma, mock, { prospectIds: ids.slice(2, 8), senderUserId: w.marcus.id }),
      enrollBatch(prisma, mock, { prospectIds: ids, senderUserId: w.marcus.id }),
    ]);
    const sent = enrolledContactIds(mock);
    expect(sent).toHaveLength(8);
    expect(new Set(sent).size).toBe(8);
    expect(await prisma.enrollment.count({ where: { status: "ACTIVE" } })).toBe(8);
  });

  it("running the same job again does nothing", async () => {
    const [p] = await claimed("marcus", 1);
    await enrollBatch(prisma, mock, { prospectIds: [p!.id], senderUserId: w.marcus.id, batchId: "job-1" });
    const before = mock.calls.length;
    const again = await enrollBatch(prisma, mock, { prospectIds: [p!.id], senderUserId: w.marcus.id, batchId: "job-1" });
    expect(again.outcomes[0]).toMatchObject({ status: "REJECTED", code: "ALREADY_ENROLLED" });
    expect(mock.calls.length).toBe(before);
  });
});

describe("enroll: the gate runs again at enroll time", () => {
  it("a domain suppressed after the claim blocks the enrollment", async () => {
    const company = await makeCompany({ domain: "latecomer.example" });
    const p = await makeProspect({ company });
    await claimProspects(prisma, ctx("marcus"), [p.id]);
    await addSuppression(prisma, { value: "latecomer.example", type: "DOMAIN", reason: "MANUAL", actor: SYSTEM });

    const { outcomes } = await enrollBatch(prisma, mock, { prospectIds: [p.id], senderUserId: w.marcus.id });
    expect(outcomes[0]).toMatchObject({ status: "REJECTED", code: "SUPPRESSED" });
    expect(mock.calls).toHaveLength(0); // Apollo never hears about this person
    expect(await prisma.enrollment.count()).toBe(0);
    expect(await stageOf(p.id)).toBe("DO_NOT_CONTACT");
  });

  it("an email that reached the address in the meantime blocks it", async () => {
    const [p] = await claimed("marcus", 1);
    await prisma.emailMessage.create({
      data: { apolloMessageId: "m-9", toEmail: p!.email!, toEmailNormalized: p!.emailNormalized!, status: "SENT", sentAt: new Date(), raw: {} },
    });
    const { outcomes } = await enrollBatch(prisma, mock, { prospectIds: [p!.id], senderUserId: w.marcus.id });
    expect(outcomes[0]).toMatchObject({ status: "REJECTED", code: "ALREADY_EMAILED" });
    expect(mock.calls).toHaveLength(0);
  });
});

describe("enroll: when Apollo says no, or says nothing", () => {
  it("records Apollo's skip reason and never tries again, in this or any other sequence", async () => {
    const [p] = await claimed("marcus", 1);
    // Someone already put this person into another sequence using the Apollo UI.
    await mock.asApolloUi(async (ui) => {
      const c = await ui.bulkCreateContacts({ run_dedupe: true, contacts: [{ email: p!.email!, first_name: "X", last_name: "Y" }] });
      await ui.addContactsToSequence({
        sequence_id: w.seq.ops.apolloSequenceId, contact_ids: [c.created_contacts![0]!.id],
        send_email_from_email_account_id: w.mailbox.sofia.apolloEmailAccountId,
        sequence_active_in_other_campaigns: false, sequence_finished_in_other_campaigns: false,
        sequence_same_company_in_same_campaign: true, sequence_unverified_email: false, sequence_no_email: false, sequence_job_change: false,
      });
    });

    const first = await enrollBatch(prisma, mock, { prospectIds: [p!.id], senderUserId: w.marcus.id });
    expect(first.outcomes[0]).toMatchObject({ status: "FAILED" });
    const e = await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: p!.id } });
    expect(e.status).toBe("FAILED");
    expect(e.error).toContain("contacts_active_in_other_campaigns");
    expect(e.error).toContain("Series A ops leaders"); // which sequence was in the way
    expect(await stageOf(p!.id)).toBe("CLAIMED");

    const calls = mock.calls.length;
    const second = await enrollBatch(prisma, mock, { prospectIds: [p!.id], senderUserId: w.marcus.id });
    expect(second.outcomes[0]).toMatchObject({ status: "REJECTED", code: "ALREADY_ENROLLED" });
    expect(mock.calls.length).toBe(calls);
    // Re-claiming for a different sequence is refused as well.
    const reclaim = await claimProspects(prisma, ctx("marcus", "directors"), [p!.id]);
    expect(reclaim.claimed).toEqual([]);

    // A failed enrollment does not use up the mailbox's daily allowance.
    await prisma.mailbox.update({ where: { id: w.mailbox.marcus.id }, data: { dailyNewContactCap: 1 } });
    const fresh = await makeProspect();
    expect((await claimProspects(prisma, ctx("marcus"), [fresh.id])).claimed).toEqual([fresh.id]);
  });

  it("only an admin release puts a failed prospect back in the pool", async () => {
    const [p] = await claimed("marcus", 1);
    mock.failNext("addContactsToSequence", new ApolloApiError("emailer_campaigns/add_contact_ids", 422, undefined, "These mailboxes are no longer active."));
    const { outcomes } = await enrollBatch(prisma, mock, { prospectIds: [p!.id], senderUserId: w.marcus.id });
    expect(outcomes[0]).toMatchObject({ status: "FAILED" });
    const e = await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: p!.id } });
    expect(e.error).toContain("no longer active");

    expect(await releaseFailedEnrollment(prisma, { enrollmentId: e.id, adminUserId: w.admin.id })).toEqual({ ok: true });
    expect(await stageOf(p!.id)).toBe("READY");
    expect(await prisma.enrollment.count()).toBe(0);
    expect(await prisma.auditEvent.count({ where: { action: "ENROLLMENT_RELEASED" } })).toBe(1);
  });

  it("an unknown answer leaves the row PENDING; recovery finds Apollo did nothing and fails it", async () => {
    const [p] = await claimed("marcus", 1);
    mock.failNext("addContactsToSequence", new ApolloApiError("emailer_campaigns/add_contact_ids", 503, undefined, "upstream timeout"));
    const { outcomes } = await enrollBatch(prisma, mock, { prospectIds: [p!.id], senderUserId: w.marcus.id });
    expect(outcomes[0]).toMatchObject({ status: "PENDING" });
    expect((await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: p!.id } })).error).toContain("Unconfirmed");

    // A retry of the job must not call Apollo again.
    const calls = mock.callCount("addContactsToSequence");
    await enrollBatch(prisma, mock, { prospectIds: [p!.id], senderUserId: w.marcus.id });
    expect(mock.callCount("addContactsToSequence")).toBe(calls);

    // Too recent to judge.
    expect(await recoverPendingEnrollments(prisma, mock)).toEqual({ activated: 0, failed: 0, stillPending: 0 });
    const r = await recoverPendingEnrollments(prisma, mock, { olderThanMs: 0 });
    expect(r).toEqual({ activated: 0, failed: 1, stillPending: 0 });
    expect(mock.callCount("addContactsToSequence")).toBe(calls); // recovery only reads
    expect((await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: p!.id } })).status).toBe("FAILED");
  });

  it("a lost response: recovery finds Apollo did enroll and marks it active, without enrolling again", async () => {
    const [p] = await claimed("marcus", 1);
    const { outcomes } = await enrollBatch(prisma, lostResponse(mock), { prospectIds: [p!.id], senderUserId: w.marcus.id });
    expect(outcomes[0]).toMatchObject({ status: "PENDING" });
    expect(await stageOf(p!.id)).toBe("CLAIMED");

    const r = await recoverPendingEnrollments(prisma, mock, { olderThanMs: 0 });
    expect(r).toEqual({ activated: 1, failed: 0, stillPending: 0 });
    expect(mock.callCount("addContactsToSequence")).toBe(1);
    expect((await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: p!.id } })).status).toBe("ACTIVE");
    expect(await stageOf(p!.id)).toBe("IN_SEQUENCE");
  });

  it("recovery waits when Apollo cannot be reached", async () => {
    const [p] = await claimed("marcus", 1);
    await enrollBatch(prisma, lostResponse(mock), { prospectIds: [p!.id], senderUserId: w.marcus.id });
    mock.failNext("searchContacts", new ApolloApiError("contacts/search", 429, undefined, "rate limited", 30));
    expect(await recoverPendingEnrollments(prisma, mock, { olderThanMs: 0 })).toEqual({ activated: 0, failed: 0, stillPending: 1 });
  });
});

describe("enroll: dry run", () => {
  it("records the enrollment but sends nothing to Apollo", async () => {
    const [p] = await claimed("marcus", 1);
    const dry = wrapDryRun(mock);
    const { outcomes } = await enrollBatch(prisma, dry, { prospectIds: [p!.id], senderUserId: w.marcus.id });
    expect(outcomes[0]).toMatchObject({ status: "ACTIVE" });
    expect(mock.calls).toHaveLength(0);
    expect(mock.contacts).toHaveLength(0);
    const row = await prisma.prospect.findUniqueOrThrow({ where: { id: p!.id }, include: { enrollment: true } });
    expect(row.apolloContactId).toBeNull(); // made-up ids are never stored
    expect(row.enrollment).toMatchObject({ status: "ACTIVE", apolloStatus: "dry-run" });
    expect(row.stage).toBe("IN_SEQUENCE");
  });
});
