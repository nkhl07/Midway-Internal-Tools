/**
 * A stateful, in-memory fake of the Apollo API, backed by fixture JSON.
 *
 * It follows the documented behaviour closely enough to exercise every code path:
 *   - People Search returns only obfuscated records (no org id, domain or headcount).
 *   - Bulk enrichment takes at most 10 ids and returns null for unmatched entries.
 *   - bulk_create dedupes by email, then by name + company, when run_dedupe is true.
 *   - add_contact_ids applies Apollo's skip rules and reports reasons per contact.
 *   - Message search omits open/click counts; /activities includes them.
 *
 * `tick()` advances the simulation: scheduled emails get sent and contacts open,
 * reply, bounce or unsubscribe at fixed, hash-derived rates (same input, same outcome).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  ApolloApiError,
  type AddToSequenceInput,
  type ApolloClient,
  type BulkCreateContactsInput,
  type CompanySearchParams,
  type ContactSearchParams,
  type EmailerMessageSearchParams,
  type MessageStat,
  type Paging,
  type PeopleSearchParams,
  type RemoveOrStopInput,
} from "./client";
import type {
  ActivityFeedResponse,
  AddToSequenceResponse,
  ApiUsageStatsResponse,
  ApolloContact,
  ApolloEmailerMessage,
  BulkCreateContactsResponse,
  BulkMatchResponse,
  CompanySearchResponse,
  ContactSearchResponse,
  CreditUsageStatsResponse,
  EmailAccountsResponse,
  EmailerMessageActivitiesResponse,
  EmailerMessageSearchResponse,
  PeopleSearchResponse,
  RemoveOrStopResponse,
  SequenceSearchResponse,
  UsersResponse,
} from "./schemas";
import emailAccountFixtures from "./fixtures/email_accounts.json";
import organizationFixtures from "./fixtures/organizations.json";
import peopleFixtures from "./fixtures/people.json";
import sequenceFixtures from "./fixtures/sequences.json";
import userFixtures from "./fixtures/users.json";

export type MockOrganization = (typeof organizationFixtures)[number];
export type MockPerson = (typeof peopleFixtures)[number];
export type MockSequence = (typeof sequenceFixtures)[number];
export type MockUser = (typeof userFixtures)[number];
export type MockEmailAccount = (typeof emailAccountFixtures)[number];

type CampaignStatus = {
  id: string;
  emailer_campaign_id: string;
  status: "active" | "failed" | "paused" | "finished";
  added_at: string;
  added_by_user_id: string | null;
  send_email_from_user_id: string | null;
  send_email_from_email_account_id: string;
  send_email_from_email_address: string | null;
  current_step_position: number;
  finished_at: string | null;
  paused_at: string | null;
  inactive_reason: string | null;
  failure_reason: string | null;
};

export type MockContact = {
  id: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  email_status: string;
  email_unsubscribed: boolean;
  title: string | null;
  organization_name: string | null;
  organization_id: string | null;
  person_id: string | null;
  owner_id: string | null;
  linkedin_url: string | null;
  created_at: string;
  updated_at: string;
  statuses: CampaignStatus[];
};

export type MockMessage = {
  id: string;
  emailer_campaign_id: string;
  campaign_position: number;
  contact_id: string;
  user_id: string | null;
  email_account_id: string;
  status: "scheduled" | "completed" | "failed";
  to_email: string;
  to_name: string;
  from_email: string;
  from_name: string;
  subject: string;
  body_text: string;
  due_at: string;
  completed_at: string | null;
  failed_at: string | null;
  bounce: boolean;
  spam_blocked: boolean;
  replied: boolean;
  reply_class: string | null;
  replied_at: string | null;
  unsubscribed: boolean;
  num_opens: number;
  num_clicks: number;
  created_at: string;
};

type MockState = { counter: number; credits: number; contacts: MockContact[]; messages: MockMessage[] };

/** What happens to one email once it is sent. */
export type StepOutcome = {
  bounce?: boolean;
  opens?: number;
  clicks?: number;
  /** A reply class from Apollo's list, e.g. "willing_to_meet", "not_interested", "unsubscribe". */
  reply?: string | null;
  unsubscribe?: boolean;
};

export type MockApolloOptions = {
  now?: () => Date;
  /** Hours between sequence steps. Default 72. */
  stepIntervalHours?: number;
  /** Persist contacts and messages to this JSON file (dev only), so they survive worker restarts. */
  stateFile?: string;
  /** Force the outcome of a send. Return undefined to use the default hash-derived outcome. */
  outcome?: (contact: MockContact, step: number) => StepOutcome | undefined;
};

export type MockCall = { method: string; args: unknown };

const OPT_OUT_LINE = "If you'd rather not hear from us, reply \"unsubscribe\" and we won't email you again.";
const ADDRESS_LINE = "Midway Ventures @ VT, 123 Example Hall, Blacksburg, VA 24061";

function hash01(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // final avalanche so that similar ids spread out
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  return (h >>> 0) / 4294967296;
}

function obfuscate(lastName: string): string {
  if (lastName.length <= 3) return `${lastName[0] ?? ""}**`;
  return `${lastName.slice(0, 2)}${"*".repeat(lastName.length - 3)}${lastName.slice(-1)}`;
}

function inRanges(value: number, ranges: string[] | undefined): boolean {
  if (!ranges || ranges.length === 0) return true;
  return ranges.some((r) => {
    const [min, max] = r.split(",").map((x) => Number(x.trim()));
    return value >= (Number.isFinite(min) ? min! : 0) && value <= (Number.isFinite(max) ? max! : Infinity);
  });
}

function paginate<T>(items: T[], paging: Paging, endpoint: string) {
  const page = Math.max(1, paging.page ?? 1);
  const perPage = paging.per_page ?? 25;
  if (perPage <= 0) throw new ApolloApiError(endpoint, 422, undefined, "Per page cannot be 0");
  const capped = Math.min(perPage, 100);
  if (page * capped > 50_000) {
    throw new ApolloApiError(endpoint, 422, undefined, "page * per_page exceeds the 50,000 record display limit");
  }
  const start = (page - 1) * capped;
  return {
    items: items.slice(start, start + capped),
    pagination: {
      page,
      per_page: capped,
      total_entries: items.length,
      total_pages: Math.max(1, Math.ceil(items.length / capped)),
    },
  };
}

export class MockApolloClient implements ApolloClient {
  readonly kind = "mock" as const;

  readonly organizations: MockOrganization[] = structuredClone(organizationFixtures);
  readonly people: MockPerson[] = structuredClone(peopleFixtures);
  readonly sequences: MockSequence[] = structuredClone(sequenceFixtures);
  readonly users: MockUser[] = structuredClone(userFixtures);
  readonly emailAccounts: MockEmailAccount[] = structuredClone(emailAccountFixtures);

  /** Every call made through the ApolloClient interface, in order. Tests assert on this. */
  calls: MockCall[] = [];

  private state: MockState = { counter: 0, credits: 0, contacts: [], messages: [] };
  private failures = new Map<string, Error[]>();
  private recording = true;
  private readonly opts: MockApolloOptions;

  constructor(opts: MockApolloOptions = {}) {
    this.opts = opts;
    if (opts.stateFile && existsSync(opts.stateFile)) {
      try {
        this.state = JSON.parse(readFileSync(opts.stateFile, "utf8")) as MockState;
      } catch {
        // A corrupt dev state file is not worth crashing over; start clean.
      }
    }
  }

  // ── Test and simulation helpers ────────────────────────────────────────────

  now(): Date {
    return this.opts.now ? this.opts.now() : new Date();
  }

  callCount(method: string): number {
    return this.calls.filter((c) => c.method === method).length;
  }

  /** Make the next call to `method` throw. Queued in order. */
  failNext(method: keyof ApolloClient, error: Error): void {
    const q = this.failures.get(method) ?? [];
    q.push(error);
    this.failures.set(method, q);
  }

  /** Run something "in the Apollo UI": same effects, but not recorded in `calls`. */
  async asApolloUi<T>(fn: (client: MockApolloClient) => Promise<T>): Promise<T> {
    const before = this.recording;
    this.recording = false;
    try {
      return await fn(this);
    } finally {
      this.recording = before;
    }
  }

  get contacts(): readonly MockContact[] {
    return this.state.contacts;
  }
  get messages(): readonly MockMessage[] {
    return this.state.messages;
  }
  get creditsConsumed(): number {
    return this.state.credits;
  }

  findContactByEmail(email: string): MockContact | undefined {
    const e = email.trim().toLowerCase();
    return this.state.contacts.find((c) => c.email?.toLowerCase() === e);
  }

  private nextId(prefix: string): string {
    this.state.counter += 1;
    return `${prefix}${this.state.counter.toString(16).padStart(24 - prefix.length, "0")}`;
  }

  private record(method: string, args: unknown): void {
    if (this.recording) this.calls.push({ method, args: structuredClone(args) });
    const queued = this.failures.get(method);
    if (queued && queued.length > 0) throw queued.shift()!;
  }

  private persist(): void {
    const file = this.opts.stateFile;
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(this.state));
  }

  private orgById(id: string | null | undefined): MockOrganization | undefined {
    return id ? this.organizations.find((o) => o.id === id) : undefined;
  }

  // ── Search and enrich ──────────────────────────────────────────────────────

  async searchCompanies(params: CompanySearchParams): Promise<CompanySearchResponse> {
    this.record("searchCompanies", params);
    this.state.credits += 1; // 1 credit per page
    const lower = (xs?: string[]) => (xs ?? []).map((x) => x.toLowerCase());
    const industries = lower(params.organization_industries);
    const tags = lower(params.q_organization_keyword_tags);
    const notTags = lower(params.q_not_organization_keyword_tags);
    const locations = lower(params.organization_locations);
    const notLocations = lower(params.organization_not_locations);
    const notSites = lower(params.not_organization_websites_list);
    const matches = this.organizations.filter((o) => {
      if (!inRanges(o.estimated_num_employees, params.organization_num_employees_ranges)) return false;
      if (params.organization_ids?.length && !params.organization_ids.includes(o.id)) return false;
      if (industries.length && !industries.includes(o.industry.toLowerCase())) return false;
      if (tags.length && !o.keywords.some((k) => tags.includes(k.toLowerCase()))) return false;
      if (notTags.length && o.keywords.some((k) => notTags.includes(k.toLowerCase()))) return false;
      if (locations.length && !locations.some((l) => o.country.toLowerCase().includes(l))) return false;
      if (notLocations.some((l) => o.country.toLowerCase().includes(l))) return false;
      if (notSites.includes(o.primary_domain)) return false;
      const funded = o.latest_funding_round_date?.slice(0, 10) ?? null;
      if (params.latest_funding_date_range_min && (!funded || funded < params.latest_funding_date_range_min)) return false;
      if (params.latest_funding_date_range_max && (!funded || funded > params.latest_funding_date_range_max)) return false;
      if (params.total_funding_range_min !== undefined && (o.total_funding ?? 0) < params.total_funding_range_min) return false;
      if (params.total_funding_range_max !== undefined && (o.total_funding ?? 0) > params.total_funding_range_max) return false;
      return true;
    });
    const { items, pagination } = paginate(matches, params, "mixed_companies/search");
    return {
      pagination,
      // Mirrors the documented search record: no employee count, industry or funding fields.
      organizations: items.map((o) => ({
        id: o.id,
        name: o.name,
        website_url: o.website_url,
        primary_domain: o.primary_domain,
        linkedin_url: o.linkedin_url,
        founded_year: o.founded_year,
      })),
      accounts: [],
    };
  }

  async searchPeople(params: PeopleSearchParams): Promise<PeopleSearchResponse> {
    this.record("searchPeople", params);
    const titles = (params.person_titles ?? []).map((t) => t.toLowerCase());
    const notTitles = (params.person_not_titles ?? []).map((t) => t.toLowerCase());
    const kw = params.q_keywords?.toLowerCase();
    const matches = this.people.filter((p) => {
      if (params.organization_ids?.length && !params.organization_ids.includes(p.organization_id)) return false;
      if (params.person_seniorities?.length && !(params.person_seniorities as string[]).includes(p.seniority)) return false;
      const title = p.title.toLowerCase();
      if (titles.length && !titles.some((t) => title.includes(t))) return false;
      if (notTitles.some((t) => title.includes(t))) return false;
      const org = this.orgById(p.organization_id);
      if (org && !inRanges(org.estimated_num_employees, params.organization_num_employees_ranges)) return false;
      if (params.contact_email_status?.length && !params.contact_email_status.includes(p.email_status ?? "unavailable")) return false;
      if (kw && !`${p.first_name} ${p.last_name} ${p.title} ${org?.name ?? ""}`.toLowerCase().includes(kw)) return false;
      return true;
    });
    const { items, pagination } = paginate(matches, params, "mixed_people/api_search");
    return {
      total_entries: pagination.total_entries,
      people: items.map((p) => ({
        id: p.id,
        first_name: p.first_name,
        last_name_obfuscated: obfuscate(p.last_name),
        title: p.title,
        last_refreshed_at: "2026-12-01T08:00:00.000+00:00",
        has_email: Boolean(p.email),
        organization: { name: this.orgById(p.organization_id)?.name ?? null, has_employee_count: true },
      })),
    };
  }

  async bulkMatchPeople(personIds: string[]): Promise<BulkMatchResponse> {
    this.record("bulkMatchPeople", personIds);
    if (personIds.length > 10) {
      throw new ApolloApiError("people/bulk_match", 422, undefined, "cannot enrich more than 10 in a single request");
    }
    const matches = personIds.map((id) => {
      const p = this.people.find((x) => x.id === id);
      if (!p) return null;
      const org = this.orgById(p.organization_id);
      return {
        id: p.id,
        first_name: p.first_name,
        last_name: p.last_name,
        name: `${p.first_name} ${p.last_name}`,
        title: p.title,
        email: p.email,
        email_status: p.email_status,
        match_confidence: "high",
        seniority: p.seniority,
        linkedin_url: p.linkedin_url,
        organization_id: p.organization_id,
        organization: org
          ? {
              id: org.id,
              name: org.name,
              website_url: org.website_url,
              primary_domain: org.primary_domain,
              founded_year: org.founded_year,
              estimated_num_employees: org.estimated_num_employees,
              industry: org.industry,
              keywords: org.keywords,
              latest_funding_stage: org.latest_funding_stage,
              total_funding: org.total_funding,
            }
          : null,
      };
    });
    const matched = matches.filter((m) => m !== null).length;
    this.state.credits += matched;
    this.persist();
    return {
      status: "success",
      error_code: null,
      error_message: null,
      total_requested_enrichments: personIds.length,
      unique_enriched_records: matched,
      missing_records: personIds.length - matched,
      credits_consumed: matched,
      matches,
    };
  }

  // ── Contacts ───────────────────────────────────────────────────────────────

  async bulkCreateContacts(input: BulkCreateContactsInput): Promise<BulkCreateContactsResponse> {
    this.record("bulkCreateContacts", input);
    if (input.contacts.length > 100) {
      throw new ApolloApiError("contacts/bulk_create", 422, undefined, "Please limit your array to 100 contacts or fewer.");
    }
    const created: MockContact[] = [];
    const existing: MockContact[] = [];
    const nowIso = this.now().toISOString();
    for (const c of input.contacts) {
      const email = c.email.trim();
      let match: MockContact | undefined;
      if (input.run_dedupe) {
        match =
          this.findContactByEmail(email) ??
          this.state.contacts.find(
            (x) =>
              Boolean(c.first_name && c.last_name && c.organization_name) &&
              x.first_name?.toLowerCase() === c.first_name?.toLowerCase() &&
              x.last_name?.toLowerCase() === c.last_name?.toLowerCase() &&
              x.organization_name?.toLowerCase() === c.organization_name?.toLowerCase(),
          );
      }
      if (match) {
        existing.push(match); // bulk_create never modifies a matched contact
        continue;
      }
      const person = this.people.find((p) => p.email?.toLowerCase() === email.toLowerCase());
      const contact: MockContact = {
        id: this.nextId("c0"),
        first_name: c.first_name ?? null,
        last_name: c.last_name ?? null,
        email,
        email_status: person?.email_status ?? "verified",
        email_unsubscribed: false,
        title: c.title ?? null,
        organization_name: c.organization_name ?? null,
        organization_id: c.organization_id ?? person?.organization_id ?? null,
        person_id: person?.id ?? null,
        owner_id: input.owner_id ?? this.users[0]?.id ?? null,
        linkedin_url: c.linkedin_url ?? null,
        created_at: nowIso,
        updated_at: nowIso,
        statuses: [],
      };
      this.state.contacts.push(contact);
      created.push(contact);
    }
    this.persist();
    const slim = (c: MockContact): ApolloContact => ({
      id: c.id,
      first_name: c.first_name,
      last_name: c.last_name,
      email: c.email,
      title: c.title,
      organization_name: c.organization_name,
      owner_id: c.owner_id,
      created_at: c.created_at,
      updated_at: c.updated_at,
    });
    return { created_contacts: created.map(slim), existing_contacts: existing.map(slim) };
  }

  private fullContact(c: MockContact): ApolloContact {
    return {
      id: c.id,
      first_name: c.first_name,
      last_name: c.last_name,
      name: [c.first_name, c.last_name].filter(Boolean).join(" "),
      title: c.title,
      email: c.email,
      email_status: c.email_status,
      email_unsubscribed: c.email_unsubscribed,
      person_id: c.person_id,
      organization_id: c.organization_id,
      organization_name: c.organization_name,
      owner_id: c.owner_id,
      linkedin_url: c.linkedin_url,
      created_at: c.created_at,
      updated_at: c.updated_at,
      emailer_campaign_ids: c.statuses.map((s) => s.emailer_campaign_id),
      contact_campaign_statuses: c.statuses.map((s) => ({ ...s, current_step_id: `${s.emailer_campaign_id}-step-${s.current_step_position}` })),
    };
  }

  async searchContacts(params: ContactSearchParams): Promise<ContactSearchResponse> {
    this.record("searchContacts", params);
    const kw = params.q_keywords?.toLowerCase();
    let items = this.state.contacts.filter(
      (c) => !kw || `${c.first_name} ${c.last_name} ${c.email} ${c.organization_name} ${c.title}`.toLowerCase().includes(kw),
    );
    const field = params.sort_by_field === "contact_created_at" ? "created_at" : "updated_at";
    const dir = params.sort_ascending ? 1 : -1;
    items = [...items].sort((a, b) => (a[field] < b[field] ? -dir : a[field] > b[field] ? dir : a.id < b.id ? -1 : 1));
    const page = paginate(items, params, "contacts/search");
    return { contacts: page.items.map((c) => this.fullContact(c)), pagination: page.pagination };
  }

  // ── Sequences ──────────────────────────────────────────────────────────────

  async searchSequences(params: Paging & { q_name?: string }): Promise<SequenceSearchResponse> {
    this.record("searchSequences", params);
    const q = params.q_name?.toLowerCase();
    const items = this.sequences.filter((s) => !q || s.name.toLowerCase().includes(q));
    const page = paginate(items, params, "emailer_campaigns/search");
    return { pagination: page.pagination, emailer_campaigns: page.items.map((s) => ({ ...s })) };
  }

  async addContactsToSequence(input: AddToSequenceInput): Promise<AddToSequenceResponse> {
    this.record("addContactsToSequence", input);
    const endpoint = "emailer_campaigns/add_contact_ids";
    const sequence = this.sequences.find((s) => s.id === input.sequence_id);
    if (!sequence) throw new ApolloApiError(endpoint, 404, undefined, "Sequence not found");
    const mailbox = this.emailAccounts.find((m) => m.id === input.send_email_from_email_account_id);
    if (!mailbox || !mailbox.active) {
      throw new ApolloApiError(endpoint, 422, undefined, "These mailboxes are no longer active.");
    }
    if (input.contact_ids.length === 0) {
      throw new ApolloApiError(endpoint, 422, undefined, "Please specify either contact_ids or label_names.");
    }
    const nowIso = this.now().toISOString();
    const added: MockContact[] = [];
    const skipped: Record<string, string> = {};
    const details: Record<string, { conflicting_sequence_id: string; conflicting_sequence_name: string }> = {};

    for (const id of input.contact_ids) {
      const contact = this.state.contacts.find((c) => c.id === id);
      if (!contact) {
        skipped[id] = "contact_not_found";
        continue;
      }
      if (contact.statuses.some((s) => s.emailer_campaign_id === sequence.id)) {
        skipped[id] = "contacts_already_exists_in_current_campaign";
        continue;
      }
      const activeElsewhere = contact.statuses.find((s) => s.status === "active" || s.status === "paused");
      if (activeElsewhere && !input.sequence_active_in_other_campaigns) {
        skipped[id] = "contacts_active_in_other_campaigns";
        details[id] = {
          conflicting_sequence_id: activeElsewhere.emailer_campaign_id,
          conflicting_sequence_name: this.sequences.find((s) => s.id === activeElsewhere.emailer_campaign_id)?.name ?? "",
        };
        continue;
      }
      const finishedElsewhere = contact.statuses.some((s) => s.status === "finished" || s.status === "failed");
      if (finishedElsewhere && !input.sequence_finished_in_other_campaigns) {
        skipped[id] = "contacts_finished_in_other_campaigns";
        continue;
      }
      if (!contact.email && !input.sequence_no_email) {
        skipped[id] = "contacts_without_email";
        continue;
      }
      if (contact.email_status !== "verified" && !input.sequence_unverified_email) {
        skipped[id] = "contacts_unverified_email";
        continue;
      }
      const sameCompany =
        contact.organization_id !== null &&
        [...added, ...this.state.contacts].some(
          (other) =>
            other.id !== contact.id &&
            other.organization_id === contact.organization_id &&
            other.statuses.some((s) => s.emailer_campaign_id === sequence.id),
        );
      if (sameCompany && !input.sequence_same_company_in_same_campaign) {
        skipped[id] = "contacts_in_same_company";
        continue;
      }
      contact.statuses.push({
        id: this.nextId("5a"),
        emailer_campaign_id: sequence.id,
        status: "active",
        added_at: nowIso,
        added_by_user_id: input.user_id ?? this.users[0]?.id ?? null,
        send_email_from_user_id: mailbox.user_id,
        send_email_from_email_account_id: mailbox.id,
        send_email_from_email_address: mailbox.email,
        current_step_position: 1,
        finished_at: null,
        paused_at: null,
        inactive_reason: null,
        failure_reason: null,
      });
      contact.updated_at = nowIso;
      this.scheduleMessage(contact, sequence, mailbox, 1, this.now());
      added.push(contact);
    }
    this.persist();
    return {
      contacts: added.map((c) => this.fullContact(c)),
      skipped_contact_ids: skipped,
      skipped_contact_details: details,
      emailer_campaign: { ...sequence },
    };
  }

  async removeOrStopContacts(input: RemoveOrStopInput): Promise<RemoveOrStopResponse> {
    this.record("removeOrStopContacts", input);
    const nowIso = this.now().toISOString();
    const touched: MockContact[] = [];
    for (const contact of this.state.contacts) {
      if (!input.contact_ids.includes(contact.id)) continue;
      let changed = false;
      for (const status of [...contact.statuses]) {
        if (!input.emailer_campaign_ids.includes(status.emailer_campaign_id)) continue;
        changed = true;
        // Pending emails are cancelled in every mode.
        this.state.messages = this.state.messages.filter(
          (m) => !(m.contact_id === contact.id && m.emailer_campaign_id === status.emailer_campaign_id && m.status === "scheduled"),
        );
        if (input.mode === "remove") {
          contact.statuses = contact.statuses.filter((s) => s !== status);
        } else if (input.mode === "mark_as_finished") {
          status.status = "finished";
          status.finished_at = nowIso;
          status.inactive_reason = "manually finished";
        } else {
          status.status = "paused";
          status.paused_at = nowIso;
          status.inactive_reason = "manually stopped";
        }
      }
      if (changed) {
        contact.updated_at = nowIso;
        touched.push(contact);
      }
    }
    this.persist();
    return {
      contacts: touched.map((c) => this.fullContact(c)),
      num_contacts: touched.length,
      contact_statuses: {},
      summary: "OK",
    };
  }

  async getContactSequenceActivity(input: { contact_id: string; sequence_id?: string }): Promise<ActivityFeedResponse> {
    this.record("getContactSequenceActivity", input);
    const contact = this.state.contacts.find((c) => c.id === input.contact_id);
    if (!contact) throw new ApolloApiError("emailer_campaigns/activity_feed", 404, undefined, "Contact not found");
    type Event = NonNullable<ActivityFeedResponse["events"]>[number];
    const events: Event[] = [];
    for (const s of contact.statuses) {
      if (input.sequence_id && s.emailer_campaign_id !== input.sequence_id) continue;
      const name = this.sequences.find((q) => q.id === s.emailer_campaign_id)?.name ?? "";
      const base = { sequence_id: s.emailer_campaign_id, sequence_name: name };
      events.push({ ...base, type: "enrolled", occurred_at: s.added_at });
      if (s.paused_at) events.push({ ...base, type: "paused", occurred_at: s.paused_at, reason: s.inactive_reason });
      if (s.status === "failed" && s.finished_at) events.push({ ...base, type: "failed", occurred_at: s.finished_at });
      if (s.status === "finished" && s.finished_at) events.push({ ...base, type: "completed", occurred_at: s.finished_at });
      for (const m of this.state.messages) {
        if (m.contact_id === contact.id && m.emailer_campaign_id === s.emailer_campaign_id && m.replied && m.replied_at) {
          events.push({ ...base, type: "replied", occurred_at: m.replied_at, step_position: m.campaign_position, emailer_message_id: m.id });
        }
      }
    }
    events.sort((a, b) => ((a.occurred_at ?? "") < (b.occurred_at ?? "") ? 1 : -1));
    return { contact_id: contact.id, events: events.slice(0, 50) };
  }

  // ── Outreach emails ────────────────────────────────────────────────────────

  private searchRecord(m: MockMessage): ApolloEmailerMessage {
    return {
      id: m.id,
      emailer_campaign_id: m.emailer_campaign_id,
      emailer_step_id: `${m.emailer_campaign_id}-step-${m.campaign_position}`,
      campaign_position: m.campaign_position,
      campaign_name: this.sequences.find((s) => s.id === m.emailer_campaign_id)?.name ?? null,
      contact_id: m.contact_id,
      user_id: m.user_id,
      email_account_id: m.email_account_id,
      status: m.status,
      to_email: m.to_email,
      to_name: m.to_name,
      from_email: m.from_email,
      from_name: m.from_name,
      subject: m.subject,
      body_text: m.body_text,
      due_at: m.due_at,
      completed_at: m.completed_at,
      failed_at: m.failed_at,
      failure_reason: null,
      not_sent_reason: null,
      bounce: m.bounce,
      spam_blocked: m.spam_blocked,
      replied: m.replied,
      reply_class: m.reply_class,
      created_at: m.created_at,
    };
  }

  private static matchesStat(m: MockMessage, stat: MessageStat): boolean {
    switch (stat) {
      case "delivered": return m.status === "completed" && !m.bounce && !m.spam_blocked;
      case "scheduled": return m.status === "scheduled";
      case "drafted": return false;
      case "not_opened": return m.status === "completed" && m.num_opens === 0;
      case "opened": return m.num_opens > 0;
      case "clicked": return m.num_clicks > 0;
      case "unsubscribed": return m.unsubscribed;
      case "demoed": return false;
      case "bounced": return m.bounce;
      case "spam_blocked": return m.spam_blocked;
      case "failed_other": return m.status === "failed";
    }
  }

  async searchEmailerMessages(params: EmailerMessageSearchParams): Promise<EmailerMessageSearchResponse> {
    this.record("searchEmailerMessages", params);
    const mode = params.emailer_message_date_range_mode ?? "due_at";
    const kw = params.q_keywords?.toLowerCase();
    const matches = this.state.messages.filter((m) => {
      if (params.emailer_campaign_ids?.length && !params.emailer_campaign_ids.includes(m.emailer_campaign_id)) return false;
      if (params.user_ids?.length && !(m.user_id && params.user_ids.includes(m.user_id))) return false;
      if (params.emailer_message_stats?.length && !params.emailer_message_stats.some((s) => MockApolloClient.matchesStat(m, s))) return false;
      if (params.emailer_message_reply_classes?.length && !(m.reply_class && params.emailer_message_reply_classes.includes(m.reply_class))) return false;
      const date = (mode === "completed_at" ? m.completed_at : m.due_at)?.slice(0, 10) ?? null;
      if (params.emailer_message_date_range_min && (!date || date < params.emailer_message_date_range_min)) return false;
      if (params.emailer_message_date_range_max && (!date || date > params.emailer_message_date_range_max)) return false;
      if (kw && !`${m.to_email} ${m.to_name} ${m.subject}`.toLowerCase().includes(kw)) return false;
      return true;
    });
    matches.sort((a, b) => (a.due_at < b.due_at ? 1 : a.due_at > b.due_at ? -1 : a.id < b.id ? -1 : 1));
    const page = paginate(matches, params, "emailer_messages/search");
    const campaignIds = new Set(page.items.map((m) => m.emailer_campaign_id));
    const steps = this.sequences
      .filter((s) => campaignIds.has(s.id))
      .flatMap((s) =>
        Array.from({ length: s.num_steps }, (_, i) => ({ id: `${s.id}-step-${i + 1}`, emailer_campaign_id: s.id, position: i + 1 })),
      );
    return {
      emailer_messages: page.items.map((m) => this.searchRecord(m)),
      emailer_steps: steps,
      pagination: page.pagination,
      num_fetch_result: null,
    };
  }

  async getEmailerMessageActivities(messageId: string): Promise<EmailerMessageActivitiesResponse> {
    this.record("getEmailerMessageActivities", messageId);
    const m = this.state.messages.find((x) => x.id === messageId);
    if (!m) throw new ApolloApiError("emailer_messages/activities", 404, undefined, "Message not found");
    return {
      emailer_message: { ...this.searchRecord(m), num_opens: m.num_opens, num_clicks: m.num_clicks, emailer_message_events: [] },
      activities: [],
    };
  }

  // ── Workspace and usage ────────────────────────────────────────────────────

  async listUsers(params: Paging = {}): Promise<UsersResponse> {
    this.record("listUsers", params);
    const page = paginate(this.users, params, "users/search");
    return { users: page.items.map((u) => ({ ...u })), pagination: page.pagination };
  }

  async listEmailAccounts(): Promise<EmailAccountsResponse> {
    this.record("listEmailAccounts", null);
    return { email_accounts: this.emailAccounts.map((m) => ({ ...m })) };
  }

  async getApiUsageStats(): Promise<ApiUsageStatsResponse> {
    this.record("getApiUsageStats", null);
    const window = (limit: number, consumed: number) => ({ limit, consumed, left_over: Math.max(0, limit - consumed) });
    const out: ApiUsageStatsResponse = {};
    const endpoints: [string, string][] = [
      ['["api/v1/mixed_people", "api_search"]', "searchPeople"],
      ['["api/v1/mixed_companies", "search"]', "searchCompanies"],
      ['["api/v1/people", "bulk_match"]', "bulkMatchPeople"],
      ['["api/v1/contacts", "bulk_create"]', "bulkCreateContacts"],
      ['["api/v1/contacts", "search"]', "searchContacts"],
      ['["api/v1/emailer_campaigns", "search"]', "searchSequences"],
      ['["api/v1/emailer_campaigns", "add_contact_ids"]', "addContactsToSequence"],
      ['["api/v1/emailer_messages", "search"]', "searchEmailerMessages"],
    ];
    for (const [key, method] of endpoints) {
      const used = this.callCount(method);
      out[key] = { day: window(2000, used), hour: window(400, used), minute: window(200, Math.min(used, 200)) };
    }
    return out;
  }

  async getCreditUsageStats(): Promise<CreditUsageStatsResponse> {
    this.record("getCreditUsageStats", null);
    const limit = 10_000;
    return {
      credit_usage_stats: {
        lead_credit: { limit, consumed: this.state.credits, left_over: Math.max(0, limit - this.state.credits) },
      },
      current_credit_cycle: { start_date: "2026-12-01", end_date: "2026-12-31" },
    };
  }

  // ── Simulation ─────────────────────────────────────────────────────────────

  private scheduleMessage(contact: MockContact, sequence: MockSequence, mailbox: MockEmailAccount, step: number, dueAt: Date): void {
    const sender = this.users.find((u) => u.id === mailbox.user_id);
    const first = contact.first_name ?? "there";
    // One fixture sequence deliberately lacks an opt-out line, to exercise the compliance warning.
    const hasOptOut = !sequence.name.toLowerCase().includes("growth-stage");
    const body = [
      `Hi ${first},`,
      step === 1
        ? `I'm a student consultant with Midway Ventures at Virginia Tech. We take on short projects for startups like ${contact.organization_name ?? "yours"}. Would a 15-minute call be useful?`
        : `Following up on my earlier note in case it got buried. Happy to share what a project with us looks like.`,
      `${sender?.name ?? "Midway Ventures"}`,
      ADDRESS_LINE,
      ...(hasOptOut ? [OPT_OUT_LINE] : []),
    ].join("\n\n");
    this.state.messages.push({
      id: this.nextId("e0"),
      emailer_campaign_id: sequence.id,
      campaign_position: step,
      contact_id: contact.id,
      user_id: mailbox.user_id,
      email_account_id: mailbox.id,
      status: "scheduled",
      to_email: contact.email ?? "",
      to_name: [contact.first_name, contact.last_name].filter(Boolean).join(" "),
      from_email: mailbox.email,
      from_name: sender?.name ?? "",
      subject: step === 1 ? `Student consulting for ${contact.organization_name ?? "your team"}` : `Re: Student consulting for ${contact.organization_name ?? "your team"}`,
      body_text: body,
      due_at: dueAt.toISOString(),
      completed_at: null,
      failed_at: null,
      bounce: false,
      spam_blocked: false,
      replied: false,
      reply_class: null,
      replied_at: null,
      unsubscribed: false,
      num_opens: 0,
      num_clicks: 0,
      created_at: this.now().toISOString(),
    });
  }

  private defaultOutcome(contact: MockContact, step: number): StepOutcome {
    const r = (salt: string) => hash01(`${contact.id}:${step}:${salt}`);
    if (step === 1 && r("bounce") < 0.04) return { bounce: true };
    const opened = r("open") < 0.5;
    if (!opened) return {};
    const outcome: StepOutcome = { opens: 1 + Math.floor(r("opens") * 3), clicks: r("click") < 0.15 ? 1 : 0 };
    if (r("unsub") < 0.04) return { ...outcome, unsubscribe: true };
    if (r("reply") < 0.22) {
      const x = r("class");
      outcome.reply =
        x < 0.3 ? "willing_to_meet" : x < 0.55 ? "follow_up_question" : x < 0.8 ? "not_interested" : x < 0.9 ? "unsubscribe" : "none_of_the_above";
    }
    return outcome;
  }

  /**
   * Advance the simulation to `now()`: send every due email and apply its outcome.
   * Returns the number of emails sent.
   */
  tick(): number {
    const now = this.now();
    const intervalMs = (this.opts.stepIntervalHours ?? 72) * 3_600_000;
    let sent = 0;
    for (let guard = 0; guard < 20; guard++) {
      const due = this.state.messages.filter((m) => m.status === "scheduled" && new Date(m.due_at) <= now);
      if (due.length === 0) break;
      for (const m of due) {
        const contact = this.state.contacts.find((c) => c.id === m.contact_id);
        const status = contact?.statuses.find((s) => s.emailer_campaign_id === m.emailer_campaign_id);
        const sequence = this.sequences.find((s) => s.id === m.emailer_campaign_id);
        const mailbox = this.emailAccounts.find((x) => x.id === m.email_account_id);
        if (!contact || !status || !sequence || !mailbox || status.status !== "active") {
          this.state.messages = this.state.messages.filter((x) => x !== m);
          continue;
        }
        const sentAt = new Date(m.due_at);
        const outcome = this.opts.outcome?.(contact, m.campaign_position) ?? this.defaultOutcome(contact, m.campaign_position);
        m.status = "completed";
        m.completed_at = sentAt.toISOString();
        sent += 1;
        contact.updated_at = now.toISOString();
        const finish = (reason: string) => {
          status.status = "finished";
          status.finished_at = now.toISOString();
          status.inactive_reason = reason;
        };
        if (outcome.bounce) {
          m.bounce = true;
          status.status = "failed";
          status.failure_reason = "bounced";
          status.finished_at = now.toISOString();
          continue;
        }
        m.num_opens = outcome.opens ?? 0;
        m.num_clicks = outcome.clicks ?? 0;
        if (outcome.unsubscribe) {
          m.unsubscribed = true;
          contact.email_unsubscribed = true;
          finish("unsubscribed");
          continue;
        }
        if (outcome.reply) {
          m.replied = true;
          m.reply_class = outcome.reply;
          m.replied_at = new Date(Math.min(now.getTime(), sentAt.getTime() + 6 * 3_600_000)).toISOString();
          finish("replied");
          continue;
        }
        if (m.campaign_position < sequence.num_steps) {
          status.current_step_position = m.campaign_position + 1;
          this.scheduleMessage(contact, sequence, mailbox, m.campaign_position + 1, new Date(sentAt.getTime() + intervalMs));
        } else {
          finish("completed all steps");
        }
      }
    }
    if (sent > 0) this.persist();
    return sent;
  }
}
