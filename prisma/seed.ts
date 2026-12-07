/**
 * Seed script: fake members, mailboxes, sequences, companies, prospects and
 * emails in every pipeline stage, so the UI can be demoed without Apollo.
 *
 *   npm run db:seed              add base data; add demo pipeline only if there are no prospects yet
 *   npm run db:seed -- --reset   wipe every table first
 *
 * Members, mailboxes and sequences come from the mock Apollo fixtures, so the
 * seeded database lines up with what the mock client returns.
 */
import "dotenv/config";
import type { EnrollmentStatus, MessageStatus, Prisma, ProspectStage, SearchRun, SizeBucket } from "@/generated/prisma/client";
import emailAccounts from "@/server/apollo/fixtures/email_accounts.json";
import organizations from "@/server/apollo/fixtures/organizations.json";
import people from "@/server/apollo/fixtures/people.json";
import sequenceFixtures from "@/server/apollo/fixtures/sequences.json";
import apolloUsers from "@/server/apollo/fixtures/users.json";
import { prisma } from "@/server/db";
import { emailDomain, normalizeDomain, normalizeEmail } from "@/server/dedup/normalize";
import { bucketForEmployeeCount, DEFAULT_RULES, saveRules } from "@/server/settings";

const RESET = process.argv.includes("--reset") || process.env.SEED_RESET === "true";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms);

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(7);

async function reset() {
  // Children first. TRUNCATE ... CASCADE keeps this short and order-independent.
  await prisma.$executeRawUnsafe(
    `TRUNCATE TABLE "EmailMessage","Enrollment","ProspectStageEvent","Prospect","Company","Suppression","SearchRun","SearchPreset","CreditLedger","AuditEvent","SyncCursor","Conflict","AppSetting","ApiUsageSnapshot","Mailbox","Sequence","User" RESTART IDENTITY CASCADE`,
  );
}

async function seedBase() {
  // Members: the first fixture user is the admin, the rest are senders.
  for (const [i, u] of apolloUsers.entries()) {
    await prisma.user.upsert({
      where: { email: u.email },
      create: { name: u.name, email: u.email, role: i === 0 ? "ADMIN" : "SENDER", apolloUserId: u.id },
      update: { name: u.name, apolloUserId: u.id },
    });
  }
  // The real first admin, if configured. Not linked to an Apollo user yet.
  const adminEmail = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  if (adminEmail && !apolloUsers.some((u) => u.email === adminEmail)) {
    await prisma.user.upsert({
      where: { email: adminEmail },
      create: { name: adminEmail.split("@")[0] ?? "Admin", email: adminEmail, role: "ADMIN" },
      update: { role: "ADMIN", active: true },
    });
  }

  const users = await prisma.user.findMany();
  const userByApolloId = new Map(users.filter((u) => u.apolloUserId).map((u) => [u.apolloUserId!, u]));
  for (const m of emailAccounts) {
    const owner = userByApolloId.get(m.user_id);
    if (!owner) continue;
    await prisma.mailbox.upsert({
      where: { apolloEmailAccountId: m.id },
      create: {
        userId: owner.id,
        apolloEmailAccountId: m.id,
        emailAddress: m.email,
        apolloDailySendLimit: m.email_daily_threshold,
      },
      update: { emailAddress: m.email, userId: owner.id },
    });
  }

  for (const s of sequenceFixtures) {
    await prisma.sequence.upsert({
      where: { apolloSequenceId: s.id },
      create: {
        apolloSequenceId: s.id,
        name: s.name,
        active: s.active,
        archived: s.archived,
        numSteps: s.num_steps,
        apolloOwnerId: s.user_id,
        lastSyncedAt: ago(10 * 60_000),
        hasOptOutText: s.name.toLowerCase().includes("growth-stage") ? false : true,
      },
      update: { name: s.name, active: s.active, archived: s.archived, numSteps: s.num_steps },
    });
  }

  if (!(await prisma.appSetting.findUnique({ where: { key: "rules" } }))) {
    await saveRules(prisma, DEFAULT_RULES, null);
  }

  const presets: { name: string; sizeBucket: SizeBucket; filters: object }[] = [
    {
      name: "Small startups: founders and VPs",
      sizeBucket: "SMALL",
      filters: { keywordTags: ["startup"], industries: [], locations: ["United States"], foundedYearMin: 2015 },
    },
    {
      name: "Larger startups: directors and up",
      sizeBucket: "LARGE",
      filters: { keywordTags: ["startup", "saas"], industries: [], locations: ["United States"], foundedYearMin: 2012 },
    },
  ];
  for (const p of presets) {
    await prisma.searchPreset.upsert({ where: { name: p.name }, create: p, update: {} });
  }
}

// What each demo stage needs in order to look real.
type Plan = {
  stage: ProspectStage;
  enriched: boolean;
  emailStatus?: string | null; // undefined = keep the fixture value
  claimed?: boolean;
  enrollment?: EnrollmentStatus;
  /** How many steps have been sent. */
  sent?: number;
  opened?: boolean;
  replyClass?: string;
  bounced?: boolean;
  unsubscribed?: boolean;
  history: ProspectStage[];
};

const PLANS: [Plan, number][] = [
  [{ stage: "SOURCED", enriched: false, history: [] }, 30],
  [{ stage: "READY", enriched: true, history: ["SOURCED"] }, 22],
  [{ stage: "UNREACHABLE", enriched: true, emailStatus: "unverified", history: ["SOURCED"] }, 7],
  [{ stage: "CLAIMED", enriched: true, claimed: true, history: ["SOURCED", "READY"] }, 8],
  [{ stage: "IN_SEQUENCE", enriched: true, enrollment: "ACTIVE", sent: 1, history: ["SOURCED", "READY", "CLAIMED"] }, 20],
  [{ stage: "OPENED", enriched: true, enrollment: "ACTIVE", sent: 2, opened: true, history: ["SOURCED", "READY", "CLAIMED", "IN_SEQUENCE"] }, 14],
  [{ stage: "REPLIED", enriched: true, enrollment: "FINISHED", sent: 2, opened: true, replyClass: "follow_up_question", history: ["SOURCED", "READY", "CLAIMED", "IN_SEQUENCE", "OPENED"] }, 8],
  [{ stage: "INTERESTED", enriched: true, enrollment: "FINISHED", sent: 1, opened: true, replyClass: "willing_to_meet", history: ["SOURCED", "READY", "CLAIMED", "IN_SEQUENCE", "OPENED", "REPLIED"] }, 5],
  [{ stage: "MEETING_BOOKED", enriched: true, enrollment: "FINISHED", sent: 2, opened: true, replyClass: "willing_to_meet", history: ["SOURCED", "READY", "CLAIMED", "IN_SEQUENCE", "OPENED", "REPLIED", "INTERESTED"] }, 4],
  [{ stage: "PROPOSAL_SENT", enriched: true, enrollment: "FINISHED", sent: 1, opened: true, replyClass: "willing_to_meet", history: ["SOURCED", "READY", "CLAIMED", "IN_SEQUENCE", "OPENED", "REPLIED", "INTERESTED", "MEETING_BOOKED"] }, 3],
  [{ stage: "WON", enriched: true, enrollment: "FINISHED", sent: 1, opened: true, replyClass: "willing_to_meet", history: ["SOURCED", "READY", "CLAIMED", "IN_SEQUENCE", "OPENED", "REPLIED", "INTERESTED", "MEETING_BOOKED", "PROPOSAL_SENT"] }, 2],
  [{ stage: "LOST", enriched: true, enrollment: "FINISHED", sent: 2, opened: true, replyClass: "follow_up_question", history: ["SOURCED", "READY", "CLAIMED", "IN_SEQUENCE", "OPENED", "REPLIED", "INTERESTED", "MEETING_BOOKED"] }, 2],
  [{ stage: "BOUNCED", enriched: true, enrollment: "FINISHED", sent: 1, bounced: true, history: ["SOURCED", "READY", "CLAIMED", "IN_SEQUENCE"] }, 4],
  [{ stage: "UNSUBSCRIBED", enriched: true, enrollment: "FINISHED", sent: 1, opened: true, unsubscribed: true, history: ["SOURCED", "READY", "CLAIMED", "IN_SEQUENCE", "OPENED"] }, 3],
  [{ stage: "NOT_INTERESTED", enriched: true, enrollment: "FINISHED", sent: 1, opened: true, replyClass: "not_interested", history: ["SOURCED", "READY", "CLAIMED", "IN_SEQUENCE", "OPENED", "REPLIED"] }, 4],
  [{ stage: "FINISHED_NO_REPLY", enriched: true, enrollment: "FINISHED", sent: 3, history: ["SOURCED", "READY", "CLAIMED", "IN_SEQUENCE"] }, 8],
  [{ stage: "DO_NOT_CONTACT", enriched: true, history: ["SOURCED", "READY"] }, 2],
];

async function seedDemo() {
  const rules = DEFAULT_RULES;
  const senders = await prisma.user.findMany({ where: { apolloUserId: { not: null } }, include: { mailboxes: true }, orderBy: { email: "asc" } });
  const sequences = await prisma.sequence.findMany({ where: { active: true }, orderBy: { name: "asc" } });
  const presets = await prisma.searchPreset.findMany({ orderBy: { name: "asc" } });
  const admin = senders.find((u) => u.role === "ADMIN") ?? senders[0]!;

  const runs: SearchRun[] = [];
  for (const [i, preset] of presets.entries()) {
    runs.push(
      await prisma.searchRun.create({
        data: {
          presetId: preset.id,
          startedById: admin.id,
          status: "SUCCEEDED",
          targetCount: 100,
          previewTotal: 240 + i * 60,
          filters: preset.filters ?? {},
          createdAt: ago((12 - i) * DAY),
          startedAt: ago((12 - i) * DAY),
          finishedAt: ago((12 - i) * DAY - 4 * 60_000),
        },
      }),
    );
  }
  const runFor = (bucket: SizeBucket) => runs.find((_, i) => presets[i]?.sizeBucket === bucket) ?? runs[0]!;

  // A flat, shuffled queue of plans so every stage is represented.
  const queue: Plan[] = PLANS.flatMap(([plan, n]) => Array.from({ length: n }, () => plan));
  for (let i = queue.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [queue[i], queue[j]] = [queue[j]!, queue[i]!];
  }

  const seenEmails = new Set<string>();
  const messageRows: Prisma.EmailMessageCreateManyInput[] = [];
  let msgSeq = 0;
  let contactSeq = 0;
  let companyIndex = 0;
  const counters = { companies: 0, prospects: 0, enrollments: 0 };

  for (const org of organizations) {
    if (queue.length === 0) break;
    const bucket = bucketForEmployeeCount(rules, org.estimated_num_employees);
    if (!bucket) continue;
    const allowed: string[] = rules.seniorities[bucket];
    const candidates = people.filter(
      (p) =>
        p.organization_id === org.id &&
        allowed.includes(p.seniority) &&
        p.email_status === "verified" &&
        !p.title.includes("duplicate profile"),
    );
    if (candidates.length === 0) continue;

    const sender = senders[companyIndex % senders.length]!;
    const mailbox = sender.mailboxes[0]!;
    const sequence = sequences[companyIndex % sequences.length]!;
    companyIndex += 1;

    // First person at a company takes the next plan; colleagues stay early in the funnel
    // so the "2 active prospects per company" rule holds in the demo data.
    const picks = candidates.slice(0, 3).map((person, k): [typeof person, Plan] => {
      if (k === 0) return [person, queue.shift()!];
      const early = queue.findIndex((p) => !p.claimed && !p.enrollment && p.stage !== "DO_NOT_CONTACT");
      return [person, early >= 0 ? queue.splice(early, 1)[0]! : { stage: "SOURCED", enriched: false, history: [] }];
    });

    const anyEnrolled = picks.some(([, plan]) => plan.enrollment);
    const anyEnriched = picks.some(([, plan]) => plan.enriched);
    const dnc = picks.some(([, plan]) => plan.stage === "DO_NOT_CONTACT");
    const company = await prisma.company.create({
      data: {
        apolloOrgId: org.id,
        name: org.name,
        domain: normalizeDomain(org.primary_domain),
        sizeBucket: bucket,
        foundedYear: org.founded_year,
        employeeCount: anyEnriched ? org.estimated_num_employees : null,
        industry: anyEnriched ? org.industry : null,
        fundingStage: anyEnriched ? org.latest_funding_stage : null,
        ownerUserId: anyEnrolled ? sender.id : null,
        ownedAt: anyEnrolled ? ago(9 * DAY) : null,
        doNotContact: dnc,
        createdAt: ago(12 * DAY),
      },
    });
    counters.companies += 1;
    if (dnc && company.domain) {
      await prisma.suppression.create({
        data: { value: company.domain, type: "DOMAIN", reason: "EXISTING_CLIENT", note: "Demo: current client", addedByUserId: admin.id },
      });
    }

    for (const [person, plan] of picks) {
      const hasEmail = plan.enriched && plan.emailStatus !== null && Boolean(person.email);
      const email = hasEmail ? person.email! : null;
      if (email && seenEmails.has(normalizeEmail(email))) continue;
      if (email) seenEmails.add(normalizeEmail(email));
      const owned = plan.claimed || plan.enrollment;
      const firstTouch = ago((2 + Math.floor(rand() * 8)) * DAY);

      const prospect = await prisma.prospect.create({
        data: {
          apolloPersonId: person.id,
          firstName: person.first_name,
          lastName: plan.enriched ? person.last_name : null,
          lastNameObfuscated: `${person.last_name.slice(0, 2)}${"*".repeat(Math.max(1, person.last_name.length - 3))}${person.last_name.slice(-1)}`,
          title: person.title,
          seniority: plan.enriched ? person.seniority : null,
          linkedinUrl: plan.enriched ? person.linkedin_url : null,
          companyId: company.id,
          email,
          emailNormalized: email ? normalizeEmail(email) : null,
          emailStatus: plan.enriched ? (plan.emailStatus === undefined ? "verified" : (plan.emailStatus ?? "unavailable")) : null,
          apolloContactId: plan.enrollment ? `seed-contact-${++contactSeq}` : null,
          stage: plan.stage,
          stageChangedAt: ago(Math.floor(rand() * 2 * DAY)),
          ownerUserId: owned ? sender.id : null,
          claimedAt: owned ? new Date(firstTouch.getTime() - HOUR) : null,
          claimSequenceId: owned ? sequence.id : null,
          claimMailboxId: owned ? mailbox.id : null,
          sourcedBySearchId: runFor(bucket).id,
          enrichRequestedAt: plan.enriched ? ago(11 * DAY) : null,
          enrichedAt: plan.enriched ? ago(11 * DAY) : null,
          notes: plan.stage === "MEETING_BOOKED" ? "Call booked for Thursday 2pm. Wants help with a pricing study." : null,
          createdAt: ago(12 * DAY),
        },
      });
      counters.prospects += 1;

      // Stage history, oldest first, ending at the current stage.
      const path = [...plan.history, plan.stage];
      const span = 12 * DAY;
      await prisma.prospectStageEvent.createMany({
        data: path.map((toStage, i) => ({
          prospectId: prospect.id,
          fromStage: i === 0 ? null : path[i - 1]!,
          toStage,
          actorType: ["INTERESTED", "MEETING_BOOKED", "PROPOSAL_SENT", "WON", "LOST", "CLAIMED"].includes(toStage) ? ("USER" as const) : ("SYSTEM" as const),
          actorUserId: ["INTERESTED", "MEETING_BOOKED", "PROPOSAL_SENT", "WON", "LOST", "CLAIMED"].includes(toStage) ? sender.id : null,
          createdAt: ago(span - (span / path.length) * i - Math.floor(rand() * HOUR)),
        })),
      });

      if (plan.stage === "DO_NOT_CONTACT" || !plan.enrollment || !email) continue;

      const enrollment = await prisma.enrollment.create({
        data: {
          prospectId: prospect.id,
          sequenceId: sequence.id,
          senderUserId: sender.id,
          mailboxId: mailbox.id,
          status: plan.enrollment,
          source: "APP",
          batchId: `seed-batch-${companyIndex}`,
          apolloStatus: plan.bounced ? "failed" : plan.enrollment === "ACTIVE" ? "active" : "finished",
          currentStep: plan.sent ?? 1,
          createdAt: firstTouch,
          enrolledAt: firstTouch,
          finishedAt: plan.enrollment === "FINISHED" ? ago(Math.floor(rand() * DAY)) : null,
        },
      });
      counters.enrollments += 1;
      await prisma.auditEvent.createMany({
        data: [
          { actorType: "USER", actorUserId: sender.id, action: "PROSPECT_CLAIMED", entityType: "Prospect", entityId: prospect.id, payload: { sequenceId: sequence.id, mailboxId: mailbox.id }, createdAt: new Date(firstTouch.getTime() - HOUR) },
          { actorType: "USER", actorUserId: sender.id, action: "ENROLLMENT_CREATED", entityType: "Enrollment", entityId: enrollment.id, payload: { prospectId: prospect.id, sequenceId: sequence.id }, createdAt: firstTouch },
        ],
      });

      const sent = plan.sent ?? 1;
      const total = sequence.numSteps ?? 3;
      for (let step = 1; step <= Math.min(sent + (plan.enrollment === "ACTIVE" ? 1 : 0), total); step++) {
        const isSent = step <= sent;
        const isLastSent = step === sent;
        const at = new Date(firstTouch.getTime() + (step - 1) * 3 * DAY);
        const sentAt = isSent ? new Date(Math.min(at.getTime(), NOW - HOUR)) : null;
        const status: MessageStatus = !isSent ? "SCHEDULED" : plan.bounced && isLastSent ? "BOUNCED" : "SENT";
        const opened = isSent && plan.opened && (isLastSent || rand() < 0.5);
        const replied = isSent && isLastSent && Boolean(plan.replyClass);
        messageRows.push({
          apolloMessageId: `seed-msg-${++msgSeq}`,
          enrollmentId: enrollment.id,
          prospectId: prospect.id,
          sequenceId: sequence.id,
          apolloContactId: prospect.apolloContactId,
          toEmail: email,
          toEmailNormalized: normalizeEmail(email),
          fromEmail: mailbox.emailAddress,
          senderUserId: sender.id,
          stepNumber: step,
          subject: step === 1 ? `Student consulting for ${org.name}` : `Re: Student consulting for ${org.name}`,
          status,
          apolloStatus: isSent ? "completed" : "scheduled",
          replyClass: replied ? plan.replyClass! : null,
          numOpens: opened ? 1 + Math.floor(rand() * 3) : 0,
          numClicks: opened && rand() < 0.2 ? 1 : 0,
          scheduledAt: at,
          sentAt,
          openedAt: opened && sentAt ? new Date(sentAt.getTime() + 2 * HOUR) : null,
          repliedAt: replied && sentAt ? new Date(sentAt.getTime() + 5 * HOUR) : null,
          bouncedAt: status === "BOUNCED" ? sentAt : null,
          unsubscribedAt: plan.unsubscribed && isLastSent && sentAt ? new Date(sentAt.getTime() + 3 * HOUR) : null,
          raw: { seeded: true },
        });
      }

      const reason = plan.bounced ? "BOUNCED" : plan.unsubscribed ? "UNSUBSCRIBED" : plan.stage === "NOT_INTERESTED" ? "NOT_INTERESTED" : null;
      if (reason) {
        await prisma.suppression.create({ data: { value: normalizeEmail(email), type: "EMAIL", reason, note: "Added automatically by sync" } });
      }
    }
  }

  await prisma.emailMessage.createMany({ data: messageRows });

  // Credits used this month.
  await prisma.creditLedger.createMany({
    data: [
      { action: "COMPANY_SEARCH", creditsUsed: 2, userId: admin.id, searchRunId: runs[0]?.id, createdAt: ago(12 * DAY) },
      { action: "COMPANY_SEARCH", creditsUsed: 1, userId: admin.id, searchRunId: runs[1]?.id, createdAt: ago(11 * DAY) },
      { action: "PEOPLE_BULK_MATCH", creditsUsed: 96, userId: admin.id, createdAt: ago(11 * DAY) },
      { action: "PEOPLE_BULK_MATCH", creditsUsed: 14, userId: senders[1]?.id ?? admin.id, createdAt: ago(3 * DAY) },
    ],
  });

  // A manual suppression and two demo conflicts (one open, one resolved).
  await prisma.suppression.create({
    data: { value: "competitor.example", type: "DOMAIN", reason: "MANUAL", note: "Demo: do not approach", addedByUserId: admin.id },
  });
  const anyEnrolled = await prisma.enrollment.findFirst({ include: { prospect: true, sequence: true } });
  await prisma.conflict.createMany({
    data: [
      {
        type: "ENROLLED_OUTSIDE_APP",
        dedupeKey: "demo:outside:1",
        details: {
          demo: true,
          email: "jamie.rivera@outsider.example",
          sequenceName: "Old pilot (archived)",
          addedBy: senders[2]?.name ?? "Unknown",
          note: "Enrolled directly in the Apollo UI; imported by sync.",
        },
        createdAt: ago(2 * DAY),
      },
      {
        type: "DUPLICATE_RECIPIENT",
        dedupeKey: "demo:dup:1",
        prospectId: anyEnrolled?.prospectId,
        details: {
          demo: true,
          email: anyEnrolled?.prospect.email,
          firstSequence: anyEnrolled?.sequence.name,
          secondSequence: "Old pilot (archived)",
        },
        resolved: true,
        resolvedById: admin.id,
        resolvedAt: ago(DAY),
        resolution: "Second enrollment removed in Apollo.",
        createdAt: ago(5 * DAY),
      },
    ],
  });

  await prisma.syncCursor.upsert({
    where: { job: "sync.all" },
    create: { job: "sync.all", lastRunAt: ago(8 * 60_000), lastSuccessAt: ago(8 * 60_000) },
    update: {},
  });

  // Keep the domain helper honest: every seeded email belongs to its company's domain.
  const stray = await prisma.prospect.findFirst({ where: { email: { not: null } }, include: { company: true } });
  if (stray?.email && stray.company?.domain && emailDomain(stray.email) !== stray.company.domain) {
    throw new Error(`Seed inconsistency: ${stray.email} does not match ${stray.company.domain}`);
  }

  return { ...counters, messages: messageRows.length };
}

async function main() {
  if (RESET) await reset();
  await seedBase();
  const existing = await prisma.prospect.count();
  if (existing > 0) {
    console.log(`Base data refreshed. Demo pipeline skipped: ${existing} prospects already exist (use --reset to start over).`);
    return;
  }
  const result = await seedDemo();
  const byStage = await prisma.prospect.groupBy({ by: ["stage"], _count: { _all: true } });
  console.log("Seeded:", result);
  console.log("Stages:", Object.fromEntries(byStage.map((s) => [s.stage, s._count._all])));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
