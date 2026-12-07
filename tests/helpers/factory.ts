/**
 * Builders for integration tests. Members, mailboxes and sequences use the ids
 * from the mock Apollo fixtures, so the mock client recognises them.
 */
import type { Company, Mailbox, Prospect, ProspectStage, Sequence, SizeBucket, User } from "@/generated/prisma/client";
import emailAccounts from "@/server/apollo/fixtures/email_accounts.json";
import sequences from "@/server/apollo/fixtures/sequences.json";
import users from "@/server/apollo/fixtures/users.json";
import { normalizeEmail } from "@/server/dedup/normalize";
import { prisma } from "./db";

let counter = 0;
const next = () => ++counter;

export type World = {
  admin: User;
  marcus: User;
  sofia: User;
  daniel: User;
  mailbox: { marcus: Mailbox; marcus2: Mailbox; sofia: Mailbox; daniel: Mailbox };
  seq: { founders: Sequence; ops: Sequence; directors: Sequence; archived: Sequence };
};

function fixtureUser(email: string) {
  const u = users.find((x) => x.email === email);
  if (!u) throw new Error(`fixture user ${email} missing`);
  return u;
}

/** Members, their mailboxes and the synced sequences. */
export async function makeWorld(): Promise<World> {
  const mk = async (email: string, role: "ADMIN" | "SENDER") => {
    const f = fixtureUser(email);
    return prisma.user.create({ data: { name: f.name, email: f.email, role, apolloUserId: f.id } });
  };
  const admin = await mk("priya.raman@midway.test", "ADMIN");
  const marcus = await mk("marcus.lee@midway.test", "SENDER");
  const sofia = await mk("sofia.alvarez@midway.test", "SENDER");
  const daniel = await mk("daniel.okafor@midway.test", "SENDER");

  const mb = async (email: string, user: User) => {
    const f = emailAccounts.find((x) => x.email === email);
    if (!f) throw new Error(`fixture mailbox ${email} missing`);
    return prisma.mailbox.create({ data: { userId: user.id, apolloEmailAccountId: f.id, emailAddress: f.email } });
  };
  const mailbox = {
    marcus: await mb("marcus.lee@midway.test", marcus),
    marcus2: await mb("marcus@outreach.midway.test", marcus),
    sofia: await mb("sofia.alvarez@midway.test", sofia),
    daniel: await mb("daniel.okafor@midway.test", daniel),
  };

  const sq = async (i: number) => {
    const f = sequences[i]!;
    return prisma.sequence.create({
      data: { apolloSequenceId: f.id, name: f.name, active: f.active, archived: f.archived, numSteps: f.num_steps ?? null },
    });
  };
  const seq = { founders: await sq(0), ops: await sq(1), directors: await sq(2), archived: await sq(3) };
  return { admin, marcus, sofia, daniel, mailbox, seq };
}

export async function makeCompany(over: Partial<{
  name: string; domain: string | null; employeeCount: number | null; sizeBucket: SizeBucket;
  ownerUserId: string | null; doNotContact: boolean; apolloOrgId: string | null;
}> = {}): Promise<Company> {
  const n = next();
  return prisma.company.create({
    data: {
      name: over.name ?? `Company ${n}`,
      domain: over.domain === undefined ? `company-${n}.example` : over.domain,
      employeeCount: over.employeeCount === undefined ? 120 : over.employeeCount,
      sizeBucket: over.sizeBucket ?? "SMALL",
      ownerUserId: over.ownerUserId ?? null,
      doNotContact: over.doNotContact ?? false,
      apolloOrgId: over.apolloOrgId === undefined ? `org-${n}` : over.apolloOrgId,
    },
  });
}

export async function makeProspect(over: Partial<{
  company: Company | null; email: string | null; emailStatus: string | null; stage: ProspectStage;
  seniority: string | null; apolloPersonId: string | null; firstName: string; lastName: string; title: string;
  createdAt: Date;
}> = {}): Promise<Prospect> {
  const n = next();
  const company = over.company === undefined ? await makeCompany() : over.company;
  const email = over.email === undefined ? `person-${n}@${company?.domain ?? "nowhere.example"}` : over.email;
  return prisma.prospect.create({
    data: {
      apolloPersonId: over.apolloPersonId === undefined ? `person-${n}` : over.apolloPersonId,
      firstName: over.firstName ?? `First${n}`,
      lastName: over.lastName ?? `Last${n}`,
      title: over.title ?? "VP of Operations",
      seniority: over.seniority === undefined ? "vp" : over.seniority,
      companyId: company?.id ?? null,
      email,
      emailNormalized: email ? normalizeEmail(email) : null,
      emailStatus: over.emailStatus === undefined ? (email ? "verified" : null) : over.emailStatus,
      stage: over.stage ?? "READY",
      ...(over.createdAt ? { createdAt: over.createdAt } : {}),
    },
  });
}

/** N READY prospects, each at its own company. */
export async function makeReadyPool(n: number): Promise<Prospect[]> {
  const out: Prospect[] = [];
  const base = Date.now() - n * 1000;
  for (let i = 0; i < n; i++) out.push(await makeProspect({ createdAt: new Date(base + i * 1000) }));
  return out;
}

export async function stageOf(prospectId: string): Promise<ProspectStage> {
  return (await prisma.prospect.findUniqueOrThrow({ where: { id: prospectId }, select: { stage: true } })).stage;
}
