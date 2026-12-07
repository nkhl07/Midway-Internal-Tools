import { beforeEach, describe, expect, it } from "vitest";
import type { RemoveOrStopInput } from "@/server/apollo/client";
import { wrapDryRun } from "@/server/apollo/dry-run-client";
import { MockApolloClient } from "@/server/apollo/mock-client";
import { claimProspects } from "@/server/dedup/claim";
import { enrollBatch, purgeDryRunEnrollments, stopEnrollment } from "@/server/dedup/enroll";
import { mailboxUsageToday } from "@/server/dedup/gate";
import { recoverAfterRestart, runEnrollBatch, runStop, type StoredOutcome } from "@/server/jobs/enroll";
import { toCsv } from "@/lib/csv";
import { prisma, resetDb } from "./helpers/db";
import { makeReadyPool, makeWorld, stageOf, type World } from "./helpers/factory";

let w: World;
let mock: MockApolloClient;
beforeEach(async () => {
  await resetDb();
  w = await makeWorld();
  mock = new MockApolloClient();
});

async function claimed(n: number) {
  const pool = await makeReadyPool(n);
  const r = await claimProspects(prisma, { senderUserId: w.marcus.id, mailboxId: w.mailbox.marcus.id, sequenceId: w.seq.founders.id }, pool.map((p) => p.id));
  expect(r.claimed).toHaveLength(n);
  return pool.map((p) => p.id);
}
const newBatch = (prospectIds: string[]) => prisma.enrollBatch.create({ data: { senderUserId: w.marcus.id, prospectIds } });

describe("enroll.batch job", () => {
  it("stores a per-prospect outcome on the batch", async () => {
    const ids = await claimed(3);
    // One of the three is suppressed between claim and enroll.
    const blocked = await prisma.prospect.findUniqueOrThrow({ where: { id: ids[1]! } });
    await prisma.suppression.create({ data: { type: "EMAIL", value: blocked.emailNormalized!, reason: "MANUAL" } });
    const batch = await newBatch(ids);

    await runEnrollBatch({ prisma, apollo: mock }, { batchId: batch.id, prospectIds: ids, senderUserId: w.marcus.id });

    const done = await prisma.enrollBatch.findUniqueOrThrow({ where: { id: batch.id } });
    expect(done.status).toBe("DONE");
    expect(done.dryRun).toBe(false);
    expect(done.finishedAt).not.toBeNull();
    const outcomes = done.outcomes as StoredOutcome[];
    expect(outcomes.map((o) => o.status).sort()).toEqual(["ACTIVE", "ACTIVE", "REJECTED"]);
    const rejected = outcomes.find((o) => o.status === "REJECTED")!;
    expect(rejected.prospectId).toBe(ids[1]);
    expect(rejected.code).toBe("SUPPRESSED");
    expect(rejected.reason).toBeTruthy();
    expect(await prisma.enrollment.count({ where: { batchId: batch.id, status: "ACTIVE" } })).toBe(2);
  });

  it("a batch delivered twice runs once", async () => {
    const ids = await claimed(2);
    const batch = await newBatch(ids);
    const data = { batchId: batch.id, prospectIds: ids, senderUserId: w.marcus.id };
    await Promise.all([runEnrollBatch({ prisma, apollo: mock }, data), runEnrollBatch({ prisma, apollo: mock }, data)]);
    await runEnrollBatch({ prisma, apollo: mock }, data);
    expect(mock.callCount("addContactsToSequence")).toBe(1);
    expect(await prisma.enrollment.count()).toBe(2);
  });

  it("marks the batch as a dry run when writes are not sent", async () => {
    const ids = await claimed(1);
    const batch = await newBatch(ids);
    await runEnrollBatch({ prisma, apollo: wrapDryRun(mock) }, { batchId: batch.id, prospectIds: ids, senderUserId: w.marcus.id });
    const done = await prisma.enrollBatch.findUniqueOrThrow({ where: { id: batch.id } });
    expect(done.dryRun).toBe(true);
    expect(mock.callCount("addContactsToSequence")).toBe(0);
    expect(mock.callCount("bulkCreateContacts")).toBe(0);
  });

  it("a worker restart closes batches left running", async () => {
    const ids = await claimed(1);
    const batch = await newBatch(ids);
    await prisma.enrollBatch.update({ where: { id: batch.id }, data: { status: "RUNNING" } });
    await recoverAfterRestart({ prisma, apollo: mock });
    const after = await prisma.enrollBatch.findUniqueOrThrow({ where: { id: batch.id } });
    expect(after.status).toBe("FAILED");
    expect(after.error).toMatch(/restarted/);
    // The batch never reached Apollo, and the job is never re-run on its own.
    expect(mock.callCount("addContactsToSequence")).toBe(0);
  });
});

describe("stop a prospect's sequence", () => {
  it("tells Apollo to stop, records who stopped it, and moves the prospect out of the active stages", async () => {
    const [id] = await claimed(1);
    await enrollBatch(prisma, mock, { prospectIds: [id!], senderUserId: w.marcus.id });
    expect(await stageOf(id!)).toBe("IN_SEQUENCE");

    const r = await stopEnrollment(prisma, mock, { prospectId: id!, userId: w.marcus.id });
    expect(r.ok).toBe(true);

    const call = mock.calls.find((c) => c.method === "removeOrStopContacts")!.args as RemoveOrStopInput;
    const p = await prisma.prospect.findUniqueOrThrow({ where: { id: id! } });
    expect(call).toMatchObject({ mode: "stop", emailer_campaign_ids: [w.seq.founders.apolloSequenceId], contact_ids: [p.apolloContactId] });
    const e = await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: id! } });
    expect(e.status).toBe("STOPPED");
    expect(e.stoppedByUserId).toBe(w.marcus.id);
    expect(e.stoppedAt).not.toBeNull();
    expect(await stageOf(id!)).toBe("FINISHED_NO_REPLY");
    expect(await prisma.auditEvent.count({ where: { action: "ENROLLMENT_STOPPED", entityId: e.id } })).toBe(1);

    // Stopping twice is harmless and does not call Apollo again.
    const again = await stopEnrollment(prisma, mock, { prospectId: id!, userId: w.marcus.id });
    expect(again.ok).toBe(true);
    expect(mock.callCount("removeOrStopContacts")).toBe(1);
  });

  it("a stopped prospect still cannot be enrolled anywhere else", async () => {
    const [id] = await claimed(1);
    await enrollBatch(prisma, mock, { prospectIds: [id!], senderUserId: w.marcus.id });
    await stopEnrollment(prisma, mock, { prospectId: id!, userId: w.marcus.id });
    const claim = await claimProspects(prisma, { senderUserId: w.sofia.id, mailboxId: w.mailbox.sofia.id, sequenceId: w.seq.ops.id }, [id!]);
    expect(claim.claimed).toEqual([]);
    expect(await prisma.enrollment.count({ where: { prospectId: id! } })).toBe(1);
  });

  it("when Apollo refuses, the enrollment stays active and the reason is shown to the sender", async () => {
    const [id] = await claimed(1);
    await enrollBatch(prisma, mock, { prospectIds: [id!], senderUserId: w.marcus.id });
    mock.failNext("removeOrStopContacts", new Error("Apollo is down"));

    await expect(runStop({ prisma, apollo: mock }, { prospectId: id!, userId: w.marcus.id })).rejects.toThrow("Apollo is down");
    const e = await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: id! } });
    expect(e.status).toBe("ACTIVE");
    expect(e.stopError).toMatch(/Apollo is down/);
    expect(await stageOf(id!)).toBe("IN_SEQUENCE");

    // The retry goes through and clears the error.
    await runStop({ prisma, apollo: mock }, { prospectId: id!, userId: w.marcus.id });
    const after = await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: id! } });
    expect(after.status).toBe("STOPPED");
    expect(after.stopError).toBeNull();
  });

  it("a dry-run enrollment is stopped locally without calling Apollo", async () => {
    const [id] = await claimed(1);
    const dry = wrapDryRun(mock);
    await enrollBatch(prisma, dry, { prospectIds: [id!], senderUserId: w.marcus.id });
    const r = await stopEnrollment(prisma, dry, { prospectId: id!, userId: w.marcus.id });
    expect(r.ok).toBe(true);
    expect(mock.callCount("removeOrStopContacts")).toBe(0);
    expect((await prisma.enrollment.findUniqueOrThrow({ where: { prospectId: id! } })).status).toBe("STOPPED");
  });
});

describe("dry-run purge", () => {
  it("returns dry-run enrollments to the pool and leaves real ones alone", async () => {
    const [real, dryA, dryB] = await claimed(3);
    await enrollBatch(prisma, mock, { prospectIds: [real!], senderUserId: w.marcus.id });
    await enrollBatch(prisma, wrapDryRun(mock), { prospectIds: [dryA!, dryB!], senderUserId: w.marcus.id });
    expect(await prisma.enrollment.count()).toBe(3);

    const purged = await purgeDryRunEnrollments(prisma, { adminUserId: w.admin.id });
    expect(purged).toBe(2);
    expect(await stageOf(dryA!)).toBe("READY");
    expect(await stageOf(dryB!)).toBe("READY");
    expect(await stageOf(real!)).toBe("IN_SEQUENCE");
    const back = await prisma.prospect.findUniqueOrThrow({ where: { id: dryA! } });
    expect(back.ownerUserId).toBeNull();
    expect(back.apolloContactId).toBeNull();
    expect(await prisma.enrollment.count()).toBe(1);

    // They can be claimed and enrolled for real afterwards.
    const claim = await claimProspects(prisma, { senderUserId: w.sofia.id, mailboxId: w.mailbox.sofia.id, sequenceId: w.seq.ops.id }, [dryA!]);
    expect(claim.claimed).toEqual([dryA]);
  });
});

describe("mailbox usage shown on the queue", () => {
  it("counts today's enrollments and open claims, not failed enrollments", async () => {
    const ids = await claimed(3);
    await enrollBatch(prisma, mock, { prospectIds: [ids[0]!], senderUserId: w.marcus.id });
    const usage = await mailboxUsageToday(prisma, w.mailbox.marcus.id, new Date(), "America/New_York");
    expect(usage).toEqual({ enrolledToday: 1, claimed: 2, used: 3 });
    await prisma.enrollment.updateMany({ data: { status: "FAILED" } });
    expect((await mailboxUsageToday(prisma, w.mailbox.marcus.id, new Date(), "America/New_York")).used).toBe(2);
  });
});

describe("csv", () => {
  it("quotes cells and neutralizes spreadsheet formulas", () => {
    const csv = toCsv(["Name", "Note"], [["Ada, Countess", 'said "hi"'], ["=HYPERLINK(1)", null], ["x", 5]]);
    expect(csv).toBe('Name,Note\r\n"Ada, Countess","said ""hi"""\r\n\'=HYPERLINK(1),\r\nx,5\r\n');
  });
});
