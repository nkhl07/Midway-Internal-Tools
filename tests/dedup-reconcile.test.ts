import { beforeEach, describe, expect, it } from "vitest";
import type { AddToSequenceInput } from "@/server/apollo/client";
import { MockApolloClient } from "@/server/apollo/mock-client";
import type { ApolloContact } from "@/server/apollo/schemas";
import { claimProspects } from "@/server/dedup/claim";
import { enrollBatch } from "@/server/dedup/enroll";
import { detectDuplicateRecipients, reconcileContact, statusForTests } from "@/server/dedup/reconcile";
import { prisma, resetDb } from "./helpers/db";
import { makeProspect, makeWorld, stageOf, type World } from "./helpers/factory";

let w: World;
let mock: MockApolloClient;
beforeEach(async () => {
  await resetDb();
  w = await makeWorld();
  mock = new MockApolloClient();
});

const flags = {
  sequence_active_in_other_campaigns: false, sequence_finished_in_other_campaigns: false, sequence_same_company_in_same_campaign: true,
  sequence_unverified_email: false, sequence_no_email: false, sequence_job_change: false,
} satisfies Partial<AddToSequenceInput>;

/** What the sync would fetch for this address. */
async function apolloContact(email: string): Promise<ApolloContact> {
  const res = await mock.asApolloUi((ui) => ui.searchContacts({ q_keywords: email, per_page: 5 }));
  return res.contacts![0]!;
}

async function enrolledByMarcus() {
  const p = await makeProspect();
  await claimProspects(prisma, { senderUserId: w.marcus.id, mailboxId: w.mailbox.marcus.id, sequenceId: w.seq.founders.id }, [p.id]);
  const { outcomes } = await enrollBatch(prisma, mock, { prospectIds: [p.id], senderUserId: w.marcus.id });
  expect(outcomes[0]!.status).toBe("ACTIVE");
  return prisma.prospect.findUniqueOrThrow({ where: { id: p.id } });
}

describe("reconciliation catches a planted duplicate", () => {
  it("same person put into a second sequence from the Apollo UI by another member", async () => {
    const p = await enrolledByMarcus();
    // Sofia, in the Apollo UI, ticks "add even if active in another sequence".
    await mock.asApolloUi((ui) =>
      ui.addContactsToSequence({
        ...flags, sequence_active_in_other_campaigns: true,
        sequence_id: w.seq.ops.apolloSequenceId, contact_ids: [p.apolloContactId!],
        send_email_from_email_account_id: w.mailbox.sofia.apolloEmailAccountId, user_id: w.sofia.apolloUserId!,
      }),
    );

    const stats = await reconcileContact(prisma, await apolloContact(p.email!));
    expect(stats.conflicts).toBe(1);

    const conflicts = await prisma.conflict.findMany();
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({ type: "DUPLICATE_RECIPIENT", prospectId: p.id, resolved: false });
    expect(conflicts[0]!.details).toMatchObject({
      email: p.email,
      first: { sequence: "Seed-stage founders: intro", sender: "Marcus Lee", source: "APP" },
      second: { sequence: "Series A ops leaders", sender: "Sofia Alvarez" },
    });
    // Still exactly one enrollment row: the original.
    const enrollments = await prisma.enrollment.findMany({ where: { prospectId: p.id } });
    expect(enrollments).toHaveLength(1);
    expect(enrollments[0]!.sequenceId).toBe(w.seq.founders.id);

    // Running the sync again does not file it twice.
    const again = await reconcileContact(prisma, await apolloContact(p.email!));
    expect(again.conflicts).toBe(0);
    expect(await prisma.conflict.count()).toBe(1);
    expect(await prisma.auditEvent.count({ where: { action: "CONFLICT_CREATED" } })).toBe(1);
  });

  it("message-level check: one address, emails from two sequences", async () => {
    const p = await makeProspect({ stage: "IN_SEQUENCE" });
    const base = { toEmail: p.email!, toEmailNormalized: p.emailNormalized!, prospectId: p.id, status: "SENT" as const, sentAt: new Date(), raw: {} };
    await prisma.emailMessage.createMany({
      data: [
        { ...base, apolloMessageId: "a-1", sequenceId: w.seq.founders.id, senderUserId: w.marcus.id, stepNumber: 1 },
        { ...base, apolloMessageId: "a-2", sequenceId: w.seq.founders.id, senderUserId: w.marcus.id, stepNumber: 2 }, // follow-up: fine
        { ...base, apolloMessageId: "b-1", sequenceId: w.seq.ops.id, senderUserId: w.sofia.id, stepNumber: 1 }, // second sequence: not fine
      ],
    });
    // A different prospect with a normal two-step thread must not be flagged.
    const ok = await makeProspect({ stage: "IN_SEQUENCE" });
    await prisma.emailMessage.createMany({
      data: [1, 2].map((n) => ({
        apolloMessageId: `ok-${n}`, toEmail: ok.email!, toEmailNormalized: ok.emailNormalized!, sequenceId: w.seq.founders.id,
        senderUserId: w.marcus.id, stepNumber: n, status: "SENT" as const, sentAt: new Date(), raw: {},
      })),
    });

    expect(await detectDuplicateRecipients(prisma)).toBe(1);
    const c = await prisma.conflict.findFirstOrThrow();
    expect(c).toMatchObject({ type: "DUPLICATE_RECIPIENT", prospectId: p.id });
    expect(c.details).toMatchObject({ email: p.emailNormalized, sequences: 2, senders: 2 });
    expect(await detectDuplicateRecipients(prisma)).toBe(0); // idempotent
  });
});

describe("reconciliation imports enrollments made outside the app", () => {
  it("a person we have never seen: imported, enrolled, flagged", async () => {
    await mock.asApolloUi(async (ui) => {
      const c = await ui.bulkCreateContacts({ run_dedupe: true, owner_id: w.sofia.apolloUserId!, contacts: [{ email: "Stranger@Elsewhere.example", first_name: "Sam", last_name: "Stranger", title: "CEO" }] });
      await ui.addContactsToSequence({
        ...flags, sequence_id: w.seq.directors.apolloSequenceId, contact_ids: [c.created_contacts![0]!.id],
        send_email_from_email_account_id: w.mailbox.sofia.apolloEmailAccountId, user_id: w.sofia.apolloUserId!,
      });
    });
    const stats = await reconcileContact(prisma, await apolloContact("stranger@elsewhere.example"));
    expect(stats).toMatchObject({ imported: 1, conflicts: 1 });

    const p = await prisma.prospect.findUniqueOrThrow({ where: { emailNormalized: "stranger@elsewhere.example" }, include: { enrollment: true } });
    expect(p).toMatchObject({ firstName: "Sam", stage: "IN_SEQUENCE", ownerUserId: w.sofia.id });
    expect(p.enrollment).toMatchObject({ source: "APOLLO_UI_IMPORT", status: "ACTIVE", sequenceId: w.seq.directors.id, senderUserId: w.sofia.id, mailboxId: w.mailbox.sofia.id });
    expect(await prisma.conflict.findFirstOrThrow()).toMatchObject({ type: "ENROLLED_OUTSIDE_APP", prospectId: p.id });

    // Idempotent.
    expect(await reconcileContact(prisma, await apolloContact("stranger@elsewhere.example"))).toMatchObject({ imported: 0, conflicts: 0 });
    expect(await prisma.enrollment.count()).toBe(1);
  });

  it("a READY prospect enrolled behind our back leaves the pool", async () => {
    const p = await makeProspect();
    await mock.asApolloUi(async (ui) => {
      const c = await ui.bulkCreateContacts({ run_dedupe: true, contacts: [{ email: p.email! }] });
      await ui.addContactsToSequence({
        ...flags, sequence_id: w.seq.ops.apolloSequenceId, contact_ids: [c.created_contacts![0]!.id],
        send_email_from_email_account_id: w.mailbox.daniel.apolloEmailAccountId,
      });
    });
    await reconcileContact(prisma, await apolloContact(p.email!));
    expect(await stageOf(p.id)).toBe("IN_SEQUENCE");
    const r = await claimProspects(prisma, { senderUserId: w.marcus.id, mailboxId: w.mailbox.marcus.id, sequenceId: w.seq.founders.id }, [p.id]);
    expect(r.claimed).toEqual([]);
    const e = await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: p.id } });
    expect(e.senderUserId).toBe(w.daniel.id); // mapped from the mailbox's Apollo user
  });

  it("an Apollo user we don't know: imported with no sender", async () => {
    await prisma.user.update({ where: { id: w.daniel.id }, data: { apolloUserId: null } });
    const p = await makeProspect();
    await mock.asApolloUi(async (ui) => {
      const c = await ui.bulkCreateContacts({ run_dedupe: true, contacts: [{ email: p.email! }] });
      await ui.addContactsToSequence({
        ...flags, sequence_id: w.seq.ops.apolloSequenceId, contact_ids: [c.created_contacts![0]!.id],
        send_email_from_email_account_id: w.mailbox.daniel.apolloEmailAccountId,
      });
    });
    await reconcileContact(prisma, await apolloContact(p.email!));
    const e = await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: p.id } });
    expect(e).toMatchObject({ senderUserId: null, source: "APOLLO_UI_IMPORT" });
  });
});

describe("reconciliation keeps known enrollments up to date", () => {
  it("no conflict and no change for a normal app enrollment", async () => {
    const p = await enrolledByMarcus();
    expect(await reconcileContact(prisma, await apolloContact(p.email!))).toEqual({ updated: 0, imported: 0, conflicts: 0, skipped: 0 });
    expect(await prisma.conflict.count()).toBe(0);
  });

  it("confirms a PENDING enrollment that Apollo shows as enrolled", async () => {
    const p = await enrolledByMarcus();
    await prisma.enrollment.update({ where: { prospectId: p.id }, data: { status: "PENDING", enrolledAt: null, apolloStatus: null } });
    await prisma.prospect.update({ where: { id: p.id }, data: { stage: "CLAIMED" } });
    expect((await reconcileContact(prisma, await apolloContact(p.email!))).updated).toBe(1);
    const e = await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: p.id } });
    expect(e.status).toBe("ACTIVE");
    expect(e.enrolledAt).not.toBeNull();
    expect(await stageOf(p.id)).toBe("IN_SEQUENCE");
  });

  it("follows Apollo when a sequence finishes or is paused there", async () => {
    const p = await enrolledByMarcus();
    await mock.asApolloUi((ui) => ui.removeOrStopContacts({ emailer_campaign_ids: [w.seq.founders.apolloSequenceId], contact_ids: [p.apolloContactId!], mode: "mark_as_finished" }));
    await reconcileContact(prisma, await apolloContact(p.email!));
    const e = await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: p.id } });
    expect(e.status).toBe("FINISHED");
    expect(e.finishedAt).not.toBeNull();
  });

  it("status rules: our stop sticks, finished never reopens", () => {
    expect(statusForTests("STOPPED", "PAUSED")).toBe("STOPPED");
    expect(statusForTests("STOPPED", "FINISHED")).toBe("STOPPED");
    expect(statusForTests("STOPPED", "ACTIVE")).toBe("ACTIVE"); // someone resumed it in Apollo
    expect(statusForTests("FINISHED", "ACTIVE")).toBe("FINISHED");
    expect(statusForTests("ACTIVE", "PAUSED")).toBe("PAUSED");
    expect(statusForTests("PENDING", "ACTIVE")).toBe("ACTIVE");
    expect(statusForTests("FAILED", "ACTIVE")).toBe("ACTIVE");
  });
});
