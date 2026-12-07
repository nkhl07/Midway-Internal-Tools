import { describe, expect, it } from "vitest";
import { ApolloApiError, type AddToSequenceInput } from "@/server/apollo/client";
import { wrapDryRun } from "@/server/apollo/dry-run-client";
import { MockApolloClient } from "@/server/apollo/mock-client";
import {
  AddToSequenceResponseSchema,
  ApiUsageStatsResponseSchema,
  BulkCreateContactsResponseSchema,
  BulkMatchResponseSchema,
  CompanySearchResponseSchema,
  ContactSearchResponseSchema,
  CreditUsageStatsResponseSchema,
  EmailAccountsResponseSchema,
  EmailerMessageActivitiesResponseSchema,
  EmailerMessageSearchResponseSchema,
  findUnknownKeys,
  parseApollo,
  PeopleSearchResponseSchema,
  SequenceSearchResponseSchema,
  UsersResponseSchema,
  ApolloParseError,
} from "@/server/apollo/schemas";
import { redact } from "@/server/log";

const T0 = new Date("2026-12-01T15:00:00.000Z");

function clockedMock(opts: ConstructorParameters<typeof MockApolloClient>[0] = {}) {
  let now = T0;
  const mock = new MockApolloClient({ now: () => now, ...opts });
  return { mock, setNow: (d: Date) => (now = d), advanceDays: (n: number) => (now = new Date(now.getTime() + n * 86_400_000)) };
}

function enrollInput(mock: MockApolloClient, contactIds: string[], overrides: Partial<AddToSequenceInput> = {}): AddToSequenceInput {
  return {
    sequence_id: mock.sequences[0]!.id,
    contact_ids: contactIds,
    send_email_from_email_account_id: mock.emailAccounts[0]!.id,
    sequence_active_in_other_campaigns: false,
    sequence_finished_in_other_campaigns: false,
    sequence_same_company_in_same_campaign: false,
    sequence_unverified_email: false,
    sequence_no_email: false,
    sequence_job_change: false,
    ...overrides,
  };
}

/** Verified people from distinct companies, so company rules don't interfere. */
function verifiedPeople(mock: MockApolloClient, n: number) {
  const seen = new Set<string>();
  const out = [];
  for (const p of mock.people) {
    if (p.email_status !== "verified" || !p.email || seen.has(p.organization_id) || p.title.includes("duplicate")) continue;
    seen.add(p.organization_id);
    out.push(p);
    if (out.length === n) break;
  }
  return out;
}

async function createContacts(mock: MockApolloClient, n: number) {
  const ppl = verifiedPeople(mock, n);
  const res = await mock.bulkCreateContacts({
    run_dedupe: true,
    contacts: ppl.map((p) => ({ first_name: p.first_name, last_name: p.last_name, email: p.email!, organization_id: p.organization_id })),
  });
  return res.created_contacts!.map((c) => c.id);
}

describe("mock Apollo: search and enrichment", () => {
  it("company search filters by headcount range and returns no headcount", async () => {
    const { mock } = clockedMock();
    const res = parseApollo(
      CompanySearchResponseSchema,
      await mock.searchCompanies({ organization_num_employees_ranges: ["11,200"], per_page: 100 }),
      "mixed_companies/search",
    );
    expect(res.organizations!.length).toBe(70);
    expect(res.organizations![0]).not.toHaveProperty("estimated_num_employees");
    expect(res.organizations![0]!.primary_domain).toMatch(/\.example$/);
    expect(res.pagination!.total_entries).toBe(70);
  });

  it("people search returns obfuscated records only", async () => {
    const { mock } = clockedMock();
    const org = mock.organizations[0]!;
    const res = parseApollo(
      PeopleSearchResponseSchema,
      await mock.searchPeople({ organization_ids: [org.id], person_seniorities: ["founder", "vp", "c_suite"] }),
      "mixed_people/api_search",
    );
    expect(res.people!.length).toBeGreaterThan(0);
    for (const p of res.people!) {
      expect(p).not.toHaveProperty("email");
      expect(p).not.toHaveProperty("last_name");
      expect(p.last_name_obfuscated).toMatch(/\*/);
      expect(p.organization?.id ?? null).toBeNull();
    }
  });

  it("rejects page * per_page beyond the 50,000 record display limit", async () => {
    const { mock } = clockedMock();
    await expect(mock.searchPeople({ page: 501, per_page: 100 })).rejects.toBeInstanceOf(ApolloApiError);
  });

  it("bulk enrichment returns null for unknown ids, charges only matches, and caps at 10", async () => {
    const { mock } = clockedMock();
    const ids = mock.people.slice(0, 3).map((p) => p.id);
    const res = parseApollo(BulkMatchResponseSchema, await mock.bulkMatchPeople([...ids, "does-not-exist"]), "people/bulk_match");
    expect(res.matches).toHaveLength(4);
    expect(res.matches![3]).toBeNull();
    expect(res.credits_consumed).toBe(3);
    expect(res.matches![0]!.organization?.estimated_num_employees).toBeTypeOf("number");
    await expect(mock.bulkMatchPeople(Array.from({ length: 11 }, (_, i) => `x${i}`))).rejects.toThrow(/more than 10/);
  });

  it("fixtures contain a second person record with the same email in a different case", () => {
    const { mock } = clockedMock();
    const dup = mock.people.find((p) => p.title.includes("duplicate profile"))!;
    const twin = mock.people.find((p) => p.id !== dup.id && p.email?.toLowerCase() === dup.email!.toLowerCase());
    expect(twin).toBeDefined();
    expect(twin!.email).not.toBe(dup.email);
  });
});

describe("mock Apollo: contacts and sequences", () => {
  it("bulk_create with run_dedupe returns an existing contact instead of creating a second one", async () => {
    const { mock } = clockedMock();
    const [p] = verifiedPeople(mock, 1);
    const first = parseApollo(
      BulkCreateContactsResponseSchema,
      await mock.bulkCreateContacts({ run_dedupe: true, contacts: [{ email: p!.email!, first_name: p!.first_name, last_name: p!.last_name }] }),
      "contacts/bulk_create",
    );
    const second = await mock.bulkCreateContacts({ run_dedupe: true, contacts: [{ email: p!.email!.toUpperCase() }] });
    expect(first.created_contacts).toHaveLength(1);
    expect(second.created_contacts).toHaveLength(0);
    expect(second.existing_contacts![0]!.id).toBe(first.created_contacts![0]!.id);
    expect(mock.contacts).toHaveLength(1);
  });

  it("without run_dedupe it creates a duplicate, as Apollo does by default", async () => {
    const { mock } = clockedMock();
    const [p] = verifiedPeople(mock, 1);
    await mock.bulkCreateContacts({ run_dedupe: false, contacts: [{ email: p!.email! }] });
    await mock.bulkCreateContacts({ run_dedupe: false, contacts: [{ email: p!.email! }] });
    expect(mock.contacts).toHaveLength(2);
  });

  it("enrolls a contact once and reports the reason when asked again", async () => {
    const { mock } = clockedMock();
    const [id] = await createContacts(mock, 1);
    const first = parseApollo(AddToSequenceResponseSchema, await mock.addContactsToSequence(enrollInput(mock, [id!])), "add_contact_ids");
    expect(first.contacts).toHaveLength(1);
    expect(first.skipped_contact_ids).toEqual({});
    const again = await mock.addContactsToSequence(enrollInput(mock, [id!]));
    expect(again.contacts).toHaveLength(0);
    expect(again.skipped_contact_ids).toEqual({ [id!]: "contacts_already_exists_in_current_campaign" });
  });

  it("skips a contact that is active in another sequence when the flag is false", async () => {
    const { mock } = clockedMock();
    const [id] = await createContacts(mock, 1);
    await mock.addContactsToSequence(enrollInput(mock, [id!]));
    const other = await mock.addContactsToSequence(enrollInput(mock, [id!], { sequence_id: mock.sequences[1]!.id }));
    expect(other.skipped_contact_ids).toEqual({ [id!]: "contacts_active_in_other_campaigns" });
    expect(other.skipped_contact_details![id!]).toMatchObject({ conflicting_sequence_id: mock.sequences[0]!.id });
  });

  it("reports unknown contacts and rejects an inactive mailbox", async () => {
    const { mock } = clockedMock();
    const res = await mock.addContactsToSequence(enrollInput(mock, ["nope"]));
    expect(res.skipped_contact_ids).toEqual({ nope: "contact_not_found" });
    await expect(
      mock.addContactsToSequence(enrollInput(mock, ["nope"], { send_email_from_email_account_id: "missing" })),
    ).rejects.toThrow(/no longer active/);
  });

  it("contact search exposes sequence state, newest update first", async () => {
    const { mock, advanceDays } = clockedMock();
    const [a, b] = await createContacts(mock, 2);
    advanceDays(1);
    await mock.addContactsToSequence(enrollInput(mock, [b!]));
    const res = parseApollo(ContactSearchResponseSchema, await mock.searchContacts({ sort_by_field: "contact_updated_at" }), "contacts/search");
    expect(res.contacts!.map((c) => c.id)).toEqual([b, a]);
    expect(res.contacts![0]!.contact_campaign_statuses![0]).toMatchObject({ status: "active", current_step_position: 1 });
    expect(res.contacts![1]!.contact_campaign_statuses).toEqual([]);
  });

  it("stop cancels the pending email and pauses the enrollment", async () => {
    const { mock } = clockedMock();
    const [id] = await createContacts(mock, 1);
    await mock.addContactsToSequence(enrollInput(mock, [id!]));
    expect(mock.messages.filter((m) => m.status === "scheduled")).toHaveLength(1);
    await mock.removeOrStopContacts({ emailer_campaign_ids: [mock.sequences[0]!.id], contact_ids: [id!], mode: "stop" });
    expect(mock.messages).toHaveLength(0);
    expect(mock.contacts[0]!.statuses[0]!.status).toBe("paused");
    expect(mock.tick()).toBe(0);
  });
});

describe("mock Apollo: simulated sending", () => {
  it("sends each step on schedule and finishes after the last one", async () => {
    const { mock, advanceDays } = clockedMock({ outcome: () => ({}) });
    const [id] = await createContacts(mock, 1);
    await mock.addContactsToSequence(enrollInput(mock, [id!]));
    expect(mock.tick()).toBe(1);
    expect(mock.tick()).toBe(0); // nothing new until the next step is due
    advanceDays(3);
    expect(mock.tick()).toBe(1);
    advanceDays(30);
    expect(mock.tick()).toBe(1); // 3-step sequence
    expect(mock.contacts[0]!.statuses[0]).toMatchObject({ status: "finished", current_step_position: 3 });
    expect(mock.messages.filter((m) => m.status === "completed")).toHaveLength(3);
    expect(mock.messages.filter((m) => m.status === "scheduled")).toHaveLength(0);
  });

  it("a reply ends the sequence and is visible on search, with counts only on /activities", async () => {
    const { mock } = clockedMock({ outcome: () => ({ opens: 2, clicks: 1, reply: "willing_to_meet" }) });
    const [id] = await createContacts(mock, 1);
    await mock.addContactsToSequence(enrollInput(mock, [id!]));
    mock.tick();
    const search = parseApollo(
      EmailerMessageSearchResponseSchema,
      await mock.searchEmailerMessages({ emailer_message_stats: ["opened"] }),
      "emailer_messages/search",
    );
    expect(search.emailer_messages).toHaveLength(1);
    const msg = search.emailer_messages![0]!;
    expect(msg).toMatchObject({ replied: true, reply_class: "willing_to_meet", status: "completed", campaign_position: 1 });
    expect(msg.num_opens ?? null).toBeNull();
    const detail = parseApollo(EmailerMessageActivitiesResponseSchema, await mock.getEmailerMessageActivities(msg.id), "activities");
    expect(detail.emailer_message).toMatchObject({ num_opens: 2, num_clicks: 1 });
    expect(mock.contacts[0]!.statuses[0]!.status).toBe("finished");
    const feed = await mock.getContactSequenceActivity({ contact_id: id! });
    expect(feed.events!.map((e) => e.type)).toEqual(expect.arrayContaining(["enrolled", "replied", "completed"]));
  });

  it("a bounce fails the enrollment; an unsubscribe marks the contact", async () => {
    const outcomes = [{ bounce: true }, { opens: 1, unsubscribe: true }];
    let i = 0;
    const { mock } = clockedMock({ outcome: () => outcomes[i++] });
    const ids = await createContacts(mock, 2);
    await mock.addContactsToSequence(enrollInput(mock, ids));
    mock.tick();
    const bounced = await mock.searchEmailerMessages({ emailer_message_stats: ["bounced"] });
    const unsub = await mock.searchEmailerMessages({ emailer_message_stats: ["unsubscribed"] });
    expect(bounced.emailer_messages).toHaveLength(1);
    expect(unsub.emailer_messages).toHaveLength(1);
    const statuses = mock.contacts.map((c) => c.statuses[0]!.status).sort();
    expect(statuses).toEqual(["failed", "finished"]);
    expect(mock.contacts.filter((c) => c.email_unsubscribed)).toHaveLength(1);
  });

  it("filters messages by sequence and date range", async () => {
    const { mock, advanceDays } = clockedMock({ outcome: () => ({}) });
    const [id] = await createContacts(mock, 1);
    await mock.addContactsToSequence(enrollInput(mock, [id!]));
    mock.tick();
    advanceDays(3);
    mock.tick();
    const early = await mock.searchEmailerMessages({
      emailer_campaign_ids: [mock.sequences[0]!.id],
      emailer_message_date_range_mode: "completed_at",
      emailer_message_date_range_min: "2026-12-01",
      emailer_message_date_range_max: "2026-12-02",
    });
    expect(early.emailer_messages).toHaveLength(1);
    const other = await mock.searchEmailerMessages({ emailer_campaign_ids: [mock.sequences[1]!.id] });
    expect(other.emailer_messages).toHaveLength(0);
  });
});

describe("mock Apollo: workspace, usage, call log", () => {
  it("returns users, mailboxes, sequences and usage in the documented shapes", async () => {
    const { mock } = clockedMock();
    const users = parseApollo(UsersResponseSchema, await mock.listUsers(), "users/search");
    const boxes = parseApollo(EmailAccountsResponseSchema, await mock.listEmailAccounts(), "email_accounts");
    const seqs = parseApollo(SequenceSearchResponseSchema, await mock.searchSequences({}), "emailer_campaigns/search");
    parseApollo(ApiUsageStatsResponseSchema, await mock.getApiUsageStats(), "api_usage_stats");
    parseApollo(CreditUsageStatsResponseSchema, await mock.getCreditUsageStats(), "credit_usage_stats");
    expect(users.users).toHaveLength(5);
    expect(boxes.email_accounts!.every((m) => users.users!.some((u) => u.id === m.user_id))).toBe(true);
    expect(seqs.emailer_campaigns!.filter((s) => s.active)).toHaveLength(3);
  });

  it("records calls, can inject failures, and hides 'Apollo UI' activity from the log", async () => {
    const { mock } = clockedMock();
    mock.failNext("searchSequences", new ApolloApiError("emailer_campaigns/search", 429, "USAGE.RATE_LIMIT.API_RATE_LIMIT_EXCEEDED", "slow down", 30));
    await expect(mock.searchSequences({})).rejects.toMatchObject({ status: 429, retryAfterSeconds: 30, isRateLimit: true });
    await mock.searchSequences({});
    expect(mock.callCount("searchSequences")).toBe(2);
    await mock.asApolloUi((ui) => ui.listUsers());
    expect(mock.callCount("listUsers")).toBe(0);
  });
});

describe("dry-run wrapper", () => {
  it("forwards reads and never sends the three write calls", async () => {
    const { mock } = clockedMock();
    const dry = wrapDryRun(mock);
    expect(dry.kind).toBe("dry-run");
    await dry.searchSequences({});
    const created = await dry.bulkCreateContacts({ run_dedupe: true, contacts: [{ email: "A@x.example" }, { email: "b@x.example" }] });
    const enrolled = await dry.addContactsToSequence(enrollInput(mock, created.created_contacts!.map((c) => c.id)));
    await dry.removeOrStopContacts({ emailer_campaign_ids: ["s"], contact_ids: ["c"], mode: "stop" });
    expect(mock.callCount("searchSequences")).toBe(1);
    expect(mock.callCount("bulkCreateContacts")).toBe(0);
    expect(mock.callCount("addContactsToSequence")).toBe(0);
    expect(mock.callCount("removeOrStopContacts")).toBe(0);
    expect(mock.contacts).toHaveLength(0);
    // Synthetic ids are stable per email, so a retried dry run is consistent.
    expect(created.created_contacts![0]!.id).toMatch(/^dryrun-/);
    const again = await dry.bulkCreateContacts({ run_dedupe: true, contacts: [{ email: "a@x.example" }] });
    expect(again.created_contacts![0]!.id).toBe(created.created_contacts![0]!.id);
    expect(enrolled.contacts).toHaveLength(2);
    expect(enrolled.skipped_contact_ids).toEqual({});
  });
});

describe("defensive parsing", () => {
  it("keeps unknown fields and reports where they are", () => {
    const data = { total_entries: "12", people: [{ id: "p1", brand_new_field: 1, organization: { name: "X", surprise: true } }], extra: {} };
    const parsed = parseApollo(PeopleSearchResponseSchema, data, "test/unknown");
    expect(parsed.total_entries).toBe(12);
    expect((parsed.people![0] as Record<string, unknown>).brand_new_field).toBe(1);
    expect(findUnknownKeys(PeopleSearchResponseSchema, data).sort()).toEqual(["extra", "people[].brand_new_field", "people[].organization.surprise"]);
  });

  it("tolerates missing and null fields", () => {
    expect(parseApollo(PeopleSearchResponseSchema, {}, "test/empty")).toEqual({});
    expect(parseApollo(BulkMatchResponseSchema, { matches: [null, { id: "p", email: null }] }, "test/nulls").matches).toHaveLength(2);
  });

  it("fails loudly when a record has no id, instead of treating it as no data", () => {
    expect(() => parseApollo(PeopleSearchResponseSchema, { people: [{ first_name: "NoId" }] }, "test/bad")).toThrow(ApolloParseError);
  });
});

describe("log redaction", () => {
  it("never prints the API key, by key name or by value", () => {
    process.env.APOLLO_API_KEY = "sk_live_abcdef123456";
    try {
      const out = JSON.stringify(
        redact({
          headers: { "x-api-key": "sk_live_abcdef123456", Authorization: "Bearer zzz" },
          url: "https://api.apollo.io/api/v1/x?api_key=sk_live_abcdef123456",
          nested: [{ note: "key is sk_live_abcdef123456" }],
          err: new Error("failed with sk_live_abcdef123456"),
        }),
      );
      expect(out).not.toContain("sk_live_abcdef123456");
      expect(out).not.toContain("Bearer zzz");
      expect(out).toContain("[REDACTED]");
    } finally {
      delete process.env.APOLLO_API_KEY;
    }
  });
});
