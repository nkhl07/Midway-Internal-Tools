/**
 * Atomic claim. A sender reserves READY prospects for one sequence and one of
 * their mailboxes. Each claim is one transaction that:
 *
 *   1. locks the sender's mailbox row            (serializes that mailbox's cap accounting)
 *   2. locks the candidate prospect rows         (FOR UPDATE SKIP LOCKED for "next N", so two
 *                                                 senders never wait on, or take, the same row)
 *   3. locks the candidates' company rows, in id order (serializes per-company rules, no deadlocks)
 *   4. runs the gate for each candidate
 *   5. UPDATE ... WHERE owner IS NULL AND stage = 'READY'   (the final arbiter)
 */
import type { PrismaClient } from "@/generated/prisma/client";
import { audit, userActor } from "@/server/audit";
import { Prisma, type Tx } from "@/server/db";
import { getEnv } from "@/server/env";
import { getRules, type Rules } from "@/server/settings";
import { setStage } from "@/server/stage";
import { checkEnrollGate, type GateCode } from "./gate";

export type ClaimRejection = { prospectId: string; code: GateCode; message: string };
export type ClaimResult = {
  claimed: string[];
  rejected: ClaimRejection[];
};

export type ClaimContext = {
  senderUserId: string;
  mailboxId: string;
  sequenceId: string;
  now?: Date;
  capTimeZone?: string;
};

export type ClaimNextInput = ClaimContext & {
  /** How many prospects to claim. */
  count: number;
  sizeBucket?: "SMALL" | "LARGE";
  /** Only prospects found by this search run. */
  searchRunId?: string;
};

const TX_OPTIONS = { maxWait: 15_000, timeout: 60_000 } as const;

function isRetryable(err: unknown): boolean {
  // 40P01 deadlock_detected, 40001 serialization_failure
  const text = err instanceof Error ? `${(err as { code?: string }).code ?? ""} ${err.message}` : "";
  return /40P01|40001|deadlock detected|could not serialize/i.test(text);
}

async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= 3 || !isRetryable(err)) throw err;
      await new Promise((r) => setTimeout(r, 25 * attempt + Math.random() * 50));
    }
  }
}

async function lockMailbox(tx: Tx, mailboxId: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "Mailbox" WHERE "id" = ${mailboxId} FOR UPDATE`;
}

async function lockCompanies(tx: Tx, companyIds: string[]): Promise<void> {
  const ids = [...new Set(companyIds)].sort();
  if (ids.length === 0) return;
  await tx.$queryRaw`SELECT "id" FROM "Company" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`;
}

/** Steps 4 and 5 for one already-locked candidate. */
async function claimLocked(
  tx: Tx,
  prospectId: string,
  ctx: ClaimContext,
  rules: Rules,
): Promise<{ ok: true } | { ok: false; code: GateCode; message: string }> {
  const now = ctx.now ?? new Date();
  const gate = await checkEnrollGate(tx, {
    prospectId,
    senderUserId: ctx.senderUserId,
    mailboxId: ctx.mailboxId,
    sequenceId: ctx.sequenceId,
    mode: "claim",
    rules,
    capTimeZone: ctx.capTimeZone ?? getEnv().capTimezone,
    now,
  });
  if (!gate.ok) return gate;

  // The conditional UPDATE decides. If it matches no row, someone else won.
  // (UPDATE "Prospect" SET ... WHERE id = $1 AND "ownerUserId" IS NULL AND stage = 'READY')
  const won = await tx.prospect.updateMany({
    where: { id: prospectId, ownerUserId: null, stage: "READY" },
    data: {
      ownerUserId: ctx.senderUserId,
      claimedAt: now,
      claimSequenceId: ctx.sequenceId,
      claimMailboxId: ctx.mailboxId,
    },
  });
  if (won.count === 0) {
    const holder = await tx.prospect.findUnique({ where: { id: prospectId }, select: { owner: { select: { name: true } } } });
    return { ok: false, code: "ALREADY_CLAIMED", message: `Already claimed by ${holder?.owner?.name ?? "another member"}.` };
  }
  await setStage(tx, prospectId, "CLAIMED", userActor(ctx.senderUserId));
  await audit(tx, {
    actor: userActor(ctx.senderUserId),
    action: "PROSPECT_CLAIMED",
    entityType: "Prospect",
    entityId: prospectId,
    payload: { sequenceId: ctx.sequenceId, mailboxId: ctx.mailboxId },
  });
  return { ok: true };
}

/**
 * Claim specific prospects (the sender ticked them in a list). A prospect another
 * sender is claiming at the same moment is reported as "already claimed by X".
 */
export async function claimProspects(prisma: PrismaClient, ctx: ClaimContext, prospectIds: string[]): Promise<ClaimResult> {
  const ids = [...new Set(prospectIds)].sort();
  const result: ClaimResult = { claimed: [], rejected: [] };
  if (ids.length === 0) return result;
  return withRetry(() =>
    prisma.$transaction(async (tx) => {
      const out: ClaimResult = { claimed: [], rejected: [] };
      const rules = await getRules(tx);
      await lockMailbox(tx, ctx.mailboxId);
      // Wait for (not skip) these rows: the caller asked for them by id.
      const rows = await tx.$queryRaw<{ id: string; companyId: string | null }[]>`
        SELECT "id", "companyId" FROM "Prospect" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`;
      await lockCompanies(tx, rows.flatMap((r) => (r.companyId ? [r.companyId] : [])));
      const found = new Set(rows.map((r) => r.id));
      for (const id of ids) {
        if (!found.has(id)) {
          out.rejected.push({ prospectId: id, code: "NOT_FOUND", message: "This prospect no longer exists." });
          continue;
        }
        const r = await claimLocked(tx, id, ctx, rules);
        if (r.ok) out.claimed.push(id);
        else out.rejected.push({ prospectId: id, code: r.code, message: r.message });
      }
      return out;
    }, TX_OPTIONS),
  );
}

/**
 * Claim the next `count` READY prospects (oldest first) that pass the gate.
 * Rows another transaction is working on are skipped, never waited for.
 */
export async function claimNext(prisma: PrismaClient, input: ClaimNextInput): Promise<ClaimResult> {
  const count = Math.max(0, Math.min(input.count, 500));
  if (count === 0) return { claimed: [], rejected: [] };
  return withRetry(() =>
    prisma.$transaction(async (tx) => {
      const out: ClaimResult = { claimed: [], rejected: [] };
      const rules = await getRules(tx);
      await lockMailbox(tx, input.mailboxId);

      const bucket = input.sizeBucket ? Prisma.sql`AND c."sizeBucket" = ${input.sizeBucket}::"SizeBucket"` : Prisma.empty;
      const run = input.searchRunId ? Prisma.sql`AND p."sourcedBySearchId" = ${input.searchRunId}` : Prisma.empty;
      // Skip companies this sender could never claim at, so they don't use up a round.
      // (The gate still makes the real decision.)
      const claimable = rules.enforceCompanyOwnership
        ? Prisma.sql`AND (c."id" IS NULL OR (c."doNotContact" = false AND (c."ownerUserId" IS NULL OR c."ownerUserId" = ${input.senderUserId})))`
        : Prisma.sql`AND (c."id" IS NULL OR c."doNotContact" = false)`;
      const seen: string[] = [];
      // Candidates can fail the gate (company at its limit, cap reached), so pull in
      // rounds until we have enough or run out. The first round locks exactly as many
      // rows as are needed, so a second sender claiming at the same moment still finds
      // the rest of the pool; later rounds widen only if candidates keep being rejected.
      for (let round = 0; round < 12 && out.claimed.length < count; round++) {
        const need = Math.min(200, (count - out.claimed.length) * 2 ** Math.min(round, 4));
        const exclude = seen.length ? Prisma.sql`AND p."id" NOT IN (${Prisma.join(seen)})` : Prisma.empty;
        const rows = await tx.$queryRaw<{ id: string; companyId: string | null }[]>`
          SELECT p."id", p."companyId"
            FROM "Prospect" p
            LEFT JOIN "Company" c ON c."id" = p."companyId"
           WHERE p."stage" = 'READY' AND p."ownerUserId" IS NULL
                 ${bucket} ${run} ${claimable} ${exclude}
           ORDER BY p."createdAt", p."id"
           LIMIT ${need}
             FOR UPDATE OF p SKIP LOCKED`;
        if (rows.length === 0) break;
        seen.push(...rows.map((r) => r.id));
        await lockCompanies(tx, rows.flatMap((r) => (r.companyId ? [r.companyId] : [])));
        for (const row of rows) {
          if (out.claimed.length >= count) break;
          const r = await claimLocked(tx, row.id, input, rules);
          if (r.ok) out.claimed.push(row.id);
          else {
            out.rejected.push({ prospectId: row.id, code: r.code, message: r.message });
            // Nothing further can be claimed on this mailbox today.
            if (r.code === "MAILBOX_CAP" || r.code === "MAILBOX_INVALID" || r.code === "SEQUENCE_INACTIVE" || r.code === "SENDER_INACTIVE") {
              return out;
            }
          }
        }
      }
      return out;
    }, TX_OPTIONS),
  );
}

/** Give a claimed prospect back to the pool. Only the owner or an admin may do this. */
export async function releaseClaim(
  prisma: PrismaClient,
  input: { prospectId: string; actorUserId: string; actorIsAdmin: boolean },
): Promise<{ ok: true } | { ok: false; message: string }> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ ownerUserId: string | null; stage: string }[]>`
      SELECT "ownerUserId", "stage" FROM "Prospect" WHERE "id" = ${input.prospectId} FOR UPDATE`;
    const row = rows[0];
    if (!row) return { ok: false as const, message: "This prospect no longer exists." };
    if (row.stage !== "CLAIMED") return { ok: false as const, message: "Only a claimed prospect can be released." };
    if (row.ownerUserId !== input.actorUserId && !input.actorIsAdmin) {
      return { ok: false as const, message: "Only the owner or an admin can release this claim." };
    }
    // Stage first: the database refuses a CLAIMED row without an owner.
    await setStage(tx, input.prospectId, "READY", userActor(input.actorUserId), "claim released");
    await tx.prospect.update({
      where: { id: input.prospectId },
      data: { ownerUserId: null, claimedAt: null, claimSequenceId: null, claimMailboxId: null },
    });
    await audit(tx, {
      actor: userActor(input.actorUserId),
      action: "CLAIM_RELEASED",
      entityType: "Prospect",
      entityId: input.prospectId,
      payload: { previousOwner: row.ownerUserId },
    });
    return { ok: true as const };
  }, TX_OPTIONS);
}
