/**
 * Generates the fixture JSON used by the mock Apollo client.
 * Deterministic: the same seed always produces the same files.
 *
 *   npx tsx scripts/gen-apollo-fixtures.ts
 *
 * All companies use the reserved ".example" TLD and all members use
 * "@midway.test", so nothing here can collide with a real address.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "../src/server/apollo/fixtures");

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
const rand = mulberry32(20261207);
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const int = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));
const hexId = () => Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(rand() * 16)]).join("");

const PREFIX = ["Bright", "North", "Blue", "Clear", "Swift", "Open", "Tidal", "Quiet", "Iron", "Maple", "Solar", "Pixel", "Lumen", "Cedar", "Atlas", "Nimbus", "Ember", "Harbor", "Vector", "Juniper", "Copper", "Arc", "Halo", "Summit", "River", "Kite", "Orbit", "Sage", "Onyx", "Fable"];
const SUFFIX = ["loop", "stack", "labs", "works", "grid", "path", "forge", "field", "mint", "base", "wave", "nest", "sync", "line", "craft", "scale", "port", "leaf", "shift", "beam"];
const INDUSTRIES = ["computer software", "information technology & services", "financial services", "hospital & health care", "internet", "marketing & advertising", "e-learning", "logistics & supply chain", "renewables & environment", "consumer goods"];
const KEYWORDS = ["saas", "b2b", "fintech", "healthtech", "edtech", "marketplace", "ai", "developer tools", "climate", "e-commerce", "analytics", "startup"];
const STAGES = ["Seed", "Series A", "Series B", "Series C", null];
const FIRST = ["Ava", "Noah", "Mia", "Liam", "Zoe", "Ethan", "Ivy", "Owen", "Nora", "Caleb", "Lena", "Mateo", "Priya", "Arjun", "Mei", "Kenji", "Amara", "Tobias", "Elena", "Rafael", "Sana", "Jonas", "Clara", "Dev", "Ines", "Felix", "Yara", "Hugo", "Tess", "Omar"];
const LAST = ["Nguyen", "Patel", "Garcia", "Kim", "Okafor", "Silva", "Novak", "Haddad", "Larsen", "Mensah", "Rossi", "Tanaka", "Cohen", "Dubois", "Ivanov", "Reyes", "Sato", "Walker", "Bianchi", "Osei", "Fischer", "Moreau", "Castillo", "Ahmed", "Lindqvist"];

const TITLES: Record<string, string[]> = {
  founder: ["Co-Founder & CEO", "Founder", "Co-Founder & CTO"],
  owner: ["Owner"],
  c_suite: ["Chief Operating Officer", "Chief Marketing Officer", "Chief Revenue Officer", "Chief Technology Officer"],
  partner: ["Managing Partner"],
  vp: ["VP of Operations", "VP of Marketing", "VP of Sales", "VP of Product"],
  head: ["Head of Growth", "Head of Operations", "Head of Strategy"],
  director: ["Director of Operations", "Director of Marketing", "Director of Business Development", "Director of Product"],
  manager: ["Marketing Manager", "Operations Manager", "Product Manager"],
  senior: ["Senior Analyst", "Senior Software Engineer"],
};
const SENIORITY_WEIGHTS: [string, number][] = [
  ["founder", 14], ["c_suite", 14], ["vp", 18], ["head", 8], ["director", 18],
  ["manager", 14], ["senior", 8], ["owner", 3], ["partner", 3],
];
function pickSeniority(): string {
  const total = SENIORITY_WEIGHTS.reduce((s, [, w]) => s + w, 0);
  let r = rand() * total;
  for (const [name, w] of SENIORITY_WEIGHTS) {
    r -= w;
    if (r <= 0) return name;
  }
  return "manager";
}

// ── Companies ────────────────────────────────────────────────────────────────
type Org = {
  id: string; name: string; website_url: string; primary_domain: string; linkedin_url: string;
  founded_year: number; estimated_num_employees: number; industry: string; keywords: string[];
  latest_funding_stage: string | null; total_funding: number | null; latest_funding_round_date: string | null;
  country: string;
};
const organizations: Org[] = [];
const usedNames = new Set<string>();
while (organizations.length < 120) {
  const name = `${pick(PREFIX)}${pick(SUFFIX)}`;
  if (usedNames.has(name)) continue;
  usedNames.add(name);
  const i = organizations.length;
  // 0-69 small, 70-109 large, 110-114 too small, 115-119 too large
  const employees = i < 70 ? int(11, 200) : i < 110 ? int(201, 2000) : i < 115 ? int(2, 10) : int(2500, 9000);
  const stage = employees < 40 ? pick(["Seed", "Seed", "Series A", null]) : employees < 300 ? pick(["Series A", "Series B", "Seed"]) : pick(STAGES);
  const domain = `${name.toLowerCase()}.example`;
  organizations.push({
    id: hexId(),
    name,
    website_url: `http://www.${domain}`,
    primary_domain: domain,
    linkedin_url: `http://www.linkedin.com/company/${name.toLowerCase()}`,
    founded_year: int(2012, 2025),
    estimated_num_employees: employees,
    industry: pick(INDUSTRIES),
    keywords: Array.from(new Set([pick(KEYWORDS), pick(KEYWORDS), "startup"])),
    latest_funding_stage: stage,
    total_funding: stage ? int(1, 80) * 1_000_000 : null,
    latest_funding_round_date: stage ? `${int(2022, 2026)}-${String(int(1, 12)).padStart(2, "0")}-15T00:00:00.000+00:00` : null,
    country: pick(["United States", "United States", "United States", "Canada", "United Kingdom"]),
  });
}

// ── People ───────────────────────────────────────────────────────────────────
type Person = {
  id: string; first_name: string; last_name: string; title: string; seniority: string;
  organization_id: string; email: string | null; email_status: string | null; linkedin_url: string;
};
const people: Person[] = [];
const usedEmails = new Set<string>();
for (const org of organizations) {
  const n = int(3, 7);
  for (let k = 0; k < n; k++) {
    const first = pick(FIRST);
    const last = pick(LAST);
    const seniority = k === 0 && org.estimated_num_employees < 200 ? "founder" : pickSeniority();
    const email = `${first}.${last}@${org.primary_domain}`.toLowerCase();
    if (usedEmails.has(email)) continue;
    usedEmails.add(email);
    const roll = rand();
    // 80% verified, 12% unverified, 8% no email at all
    const status = roll < 0.8 ? "verified" : roll < 0.92 ? "unverified" : null;
    people.push({
      id: hexId(),
      first_name: first,
      last_name: last,
      title: pick(TITLES[seniority]!),
      seniority,
      organization_id: org.id,
      email: status ? email : null,
      email_status: status ? status : "unavailable",
      linkedin_url: `http://www.linkedin.com/in/${first}-${last}-${hexId().slice(0, 6)}`.toLowerCase(),
    });
  }
}

// Planted duplicate: a second Apollo person record that resolves to the SAME
// email as an existing person (Apollo does this when a profile is duplicated).
// The app must refuse to treat it as a second prospect.
const original = people.find((p) => p.email_status === "verified" && p.seniority === "vp")!;
people.push({
  ...original,
  id: hexId(),
  title: `${original.title} (duplicate profile)`,
  email: original.email!.toUpperCase(), // differs only by case, to exercise normalization
});

// ── Workspace: users, mailboxes, sequences ───────────────────────────────────
const MEMBERS = [
  ["Priya", "Raman"], ["Marcus", "Lee"], ["Sofia", "Alvarez"], ["Daniel", "Okafor"], ["Hannah", "Kim"],
] as const;
const users = MEMBERS.map(([first_name, last_name]) => ({
  id: hexId(),
  team_id: "6095a710bd01d100a506d4ac",
  first_name,
  last_name,
  name: `${first_name} ${last_name}`,
  email: `${first_name}.${last_name}@midway.test`.toLowerCase(),
  title: "Consultant",
  deleted: false,
  should_include_unsubscribe_link: first_name !== "Daniel", // one member has it off, for the compliance warning
  enable_open_tracking: true,
  enable_click_tracking: true,
  created_at: "2026-08-20T14:00:00.000Z",
}));

const email_accounts = users.flatMap((u, i) => {
  const base = {
    user_id: u.id,
    type: "gmail",
    provider_display_name: "Gmail",
    active: true,
    aliases: [] as string[],
    email_daily_threshold: 50,
    max_outbound_emails_per_hour: 6,
    seconds_delay_between_emails: 600,
    revoked_at: null,
    inactive_reason: null,
    last_synced_at: "2026-12-06T12:00:00.000Z",
    created_at: "2026-08-21T14:00:00.000Z",
  };
  const accounts = [{ ...base, id: hexId(), email: u.email, default: true }];
  // Marcus has a second mailbox on an outreach domain.
  if (i === 1) accounts.push({ ...base, id: hexId(), email: "marcus@outreach.midway.test", default: false });
  return accounts;
});

const sequences = [
  { name: "Seed-stage founders: intro", num_steps: 3, active: true, archived: false, owner: 0 },
  { name: "Series A ops leaders", num_steps: 4, active: true, archived: false, owner: 1 },
  { name: "Growth-stage directors", num_steps: 3, active: true, archived: false, owner: 2 },
  { name: "Old pilot (archived)", num_steps: 2, active: false, archived: true, owner: 0 },
].map((s) => ({
  id: hexId(),
  name: s.name,
  archived: s.archived,
  active: s.active,
  num_steps: s.num_steps,
  user_id: users[s.owner]!.id,
  max_emails_per_day: 100,
  created_at: "2026-09-01T15:00:00.000Z",
  last_used_at: "2026-12-05T15:00:00.000Z",
  mark_finished_if_reply: true,
  creation_type: "new",
}));

mkdirSync(OUT, { recursive: true });
const write = (name: string, data: unknown) =>
  writeFileSync(join(OUT, name), JSON.stringify(data, null, 1) + "\n");
write("organizations.json", organizations);
write("people.json", people);
write("users.json", users);
write("email_accounts.json", email_accounts);
write("sequences.json", sequences);
console.log(
  `organizations=${organizations.length} people=${people.length} users=${users.length} mailboxes=${email_accounts.length} sequences=${sequences.length}`,
);
