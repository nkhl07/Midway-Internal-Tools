import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApolloApiError } from "@/server/apollo/client";
import { buildQuery, HttpApolloClient } from "@/server/apollo/http-client";
import { ApolloRateLimiter, RateLimitWaitError } from "@/server/apollo/rate-limiter";

const KEY = "sk-test-apollo-key-123456";

type Call = { url: URL; method: string; headers: Record<string, string>; body: unknown };

/** A scripted fetch: each response is used once, in order. */
function fakeFetch(responses: (Response | Error)[]) {
  const calls: Call[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: new URL(String(input)),
      method: init?.method ?? "GET",
      headers: init?.headers as Record<string, string>,
      body: init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined,
    });
    const next = responses.shift();
    if (!next) throw new Error("fakeFetch: no response scripted");
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
  return { impl, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function client(responses: (Response | Error)[]) {
  const f = fakeFetch(responses);
  const sleeps: number[] = [];
  // A fake clock that sleep() advances, so waiting costs no real time.
  let now = 1_000_000;
  const sleep = async (ms: number) => {
    sleeps.push(ms);
    now += ms;
  };
  const limiter = new ApolloRateLimiter({ plan: "basic", now: () => now, sleep });
  const c = new HttpApolloClient({ apiKey: KEY, plan: "basic", fetch: f.impl, sleep, limiter });
  return { c, calls: f.calls, sleeps };
}

let logged: string[];
beforeEach(() => {
  logged = [];
  process.env.LOG_LEVEL = "debug";
  process.env.APOLLO_API_KEY = KEY;
  vi.spyOn(console, "log").mockImplementation((line: string) => void logged.push(line));
  vi.spyOn(console, "error").mockImplementation((line: string) => void logged.push(line));
});
afterEach(() => {
  vi.restoreAllMocks();
  process.env.LOG_LEVEL = "error";
  delete process.env.APOLLO_API_KEY;
});

describe("request building", () => {
  it("arrays use Apollo's [] suffix; empty values are omitted", () => {
    expect(buildQuery({ a: ["x", "y z"], b: undefined, c: null, d: false, e: 3, "r[min]": 5 })).toBe("a%5B%5D=x&a%5B%5D=y%20z&d=false&e=3&r%5Bmin%5D=5");
  });

  it("sends the key in the x-api-key header and nowhere else", async () => {
    const { c, calls } = client([json({ users: [] })]);
    await c.listUsers({ page: 1, per_page: 50 });
    expect(calls[0]!.url.origin + calls[0]!.url.pathname).toBe("https://api.apollo.io/api/v1/users/search");
    expect(calls[0]!.headers["x-api-key"]).toBe(KEY);
    expect(calls[0]!.url.toString()).not.toContain(KEY);
  });

  it("enrichment always asks for business emails only", async () => {
    const { c, calls } = client([json({ matches: [{ id: "p1", email: "a@b.example", email_status: "verified" }, null], credits_consumed: 1 })]);
    const res = await c.bulkMatchPeople(["p1", "p2"]);
    expect(res.matches).toHaveLength(2);
    const call = calls[0]!;
    expect(call.method).toBe("POST");
    expect(call.url.pathname).toBe("/api/v1/people/bulk_match");
    expect(call.url.searchParams.get("reveal_personal_emails")).toBe("false");
    expect(call.url.searchParams.get("reveal_phone_number")).toBe("false");
    expect(call.url.searchParams.has("run_waterfall_email")).toBe(false);
    expect(call.body).toEqual({ details: [{ id: "p1" }, { id: "p2" }] });
    await expect(c.bulkMatchPeople(Array.from({ length: 11 }, (_, i) => `p${i}`))).rejects.toThrow(/at most 10/);
  });

  it("company search maps range filters and keeps the bucket range", async () => {
    const { c, calls } = client([json({ organizations: [], pagination: { page: "1", total_entries: 0 } })]);
    await c.searchCompanies({ organization_num_employees_ranges: ["11,200"], q_organization_keyword_tags: ["startup", "saas"], total_funding_range_min: 1000000, latest_funding_date_range_min: "2024-01-01", page: 2, per_page: 100 });
    const q = calls[0]!.url.searchParams;
    expect(q.getAll("organization_num_employees_ranges[]")).toEqual(["11,200"]);
    expect(q.getAll("q_organization_keyword_tags[]")).toEqual(["startup", "saas"]);
    expect(q.get("total_funding_range[min]")).toBe("1000000");
    expect(q.get("latest_funding_date_range[min]")).toBe("2024-01-01");
    expect(q.get("page")).toBe("2");
  });

  it("enrollment sends every 'enroll anyway' flag explicitly as false, as query params", async () => {
    const { c, calls } = client([json({ contacts: [{ id: "c1" }], skipped_contact_ids: {} })]);
    await c.addContactsToSequence({
      sequence_id: "seq1", contact_ids: ["c1", "c2"], send_email_from_email_account_id: "mb1", user_id: "u1",
      sequence_active_in_other_campaigns: false, sequence_finished_in_other_campaigns: false, sequence_same_company_in_same_campaign: false,
      sequence_unverified_email: false, sequence_no_email: false, sequence_job_change: false,
    });
    const call = calls[0]!;
    expect(call.url.pathname).toBe("/api/v1/emailer_campaigns/seq1/add_contact_ids");
    const q = call.url.searchParams;
    expect(q.get("emailer_campaign_id")).toBe("seq1");
    expect(q.getAll("contact_ids[]")).toEqual(["c1", "c2"]);
    expect(q.get("send_email_from_email_account_id")).toBe("mb1");
    expect(q.get("user_id")).toBe("u1");
    for (const flag of ["sequence_active_in_other_campaigns", "sequence_finished_in_other_campaigns", "sequence_same_company_in_same_campaign", "sequence_unverified_email", "sequence_no_email", "sequence_job_change"]) {
      expect(q.get(flag)).toBe("false");
    }
    expect(call.body).toBeUndefined();
  });

  it("contact creation uses bulk_create with run_dedupe and the member as owner", async () => {
    const { c, calls } = client([json({ created_contacts: [{ id: "c1", email: "a@b.example" }], existing_contacts: [] })]);
    await c.bulkCreateContacts({ run_dedupe: true, owner_id: "u1", contacts: [{ email: "a@b.example", first_name: "A" }] });
    expect(calls[0]!.url.pathname).toBe("/api/v1/contacts/bulk_create");
    expect(calls[0]!.body).toEqual({ contacts: [{ email: "a@b.example", first_name: "A" }], run_dedupe: true, owner_id: "u1" });
  });
});

describe("errors, retries and logging", () => {
  it("reads both error shapes", async () => {
    const modern = client([json({ error_details: { code: "AUTH.AUTHORIZATION.ENDPOINT_ACCESS_DENIED", message: "Master key required" } }, 403)]);
    const e1 = (await modern.c.listEmailAccounts().catch((e: unknown) => e)) as ApolloApiError;
    expect(e1).toBeInstanceOf(ApolloApiError);
    expect(e1).toMatchObject({ status: 403, code: "AUTH.AUTHORIZATION.ENDPOINT_ACCESS_DENIED" });
    expect(e1.message).toContain("Master key required");

    const legacy = client([json({ error: "These mailboxes are no longer active." }, 422)]);
    const e2 = (await legacy.c.listEmailAccounts().catch((e: unknown) => e)) as ApolloApiError;
    expect(e2.status).toBe(422);
    expect(e2.message).toContain("no longer active");
  });

  it("429: waits for retry-after, then tries again", async () => {
    const { c, calls, sleeps } = client([
      json({ error_details: { code: "USAGE.RATE_LIMIT.API_RATE_LIMIT_EXCEEDED", message: "slow down" } }, 429, { "retry-after": "7" }),
      json({ email_accounts: [] }),
    ]);
    await c.listEmailAccounts();
    expect(calls).toHaveLength(2);
    expect(sleeps.some((ms) => ms > 6000 && ms <= 7000)).toBe(true);
    expect(c.limiter.usage().find((u) => u.endpoint === "email_accounts")!.rateLimited).toBe(1);
  });

  it("a read is retried after a 5xx or a network error", async () => {
    const { c, calls } = client([json({}, 502), new Error("ECONNRESET"), json({ emailer_campaigns: [] })]);
    await c.searchSequences({ page: 1 });
    expect(calls).toHaveLength(3);
  });

  it("a write is never retried when the outcome is unknown", async () => {
    const input = {
      sequence_id: "s", contact_ids: ["c"], send_email_from_email_account_id: "m",
      sequence_active_in_other_campaigns: false, sequence_finished_in_other_campaigns: false, sequence_same_company_in_same_campaign: false,
      sequence_unverified_email: false, sequence_no_email: false, sequence_job_change: false,
    };
    const a = client([json({}, 503), json({ contacts: [] })]);
    await expect(a.c.addContactsToSequence(input)).rejects.toMatchObject({ status: 503 });
    expect(a.calls).toHaveLength(1);

    const b = client([new Error("socket hang up"), json({ contacts: [] })]);
    await expect(b.c.addContactsToSequence(input)).rejects.toMatchObject({ status: 0, code: "NETWORK_ERROR" });
    expect(b.calls).toHaveLength(1);

    // A 429 is different: Apollo did not run the request, so it is retried.
    const d = client([json({}, 429, { "retry-after": "1" }), json({ contacts: [{ id: "c" }] })]);
    await d.c.addContactsToSequence(input);
    expect(d.calls).toHaveLength(2);
  });

  it("logs endpoint, status, duration and credits for every call, and never the key", async () => {
    const { c } = client([
      json({ matches: [{ id: "p1", email: "a@b.example" }], credits_consumed: 1 }, 200, { "x-minute-requests-left": "199", "x-hourly-requests-left": "380", "x-24-hour-requests-left": "1900" }),
      json({ error: `bad key ${KEY}` }, 401),
    ]);
    await c.bulkMatchPeople(["p1"]);
    await c.listUsers().catch(() => undefined);

    const lines = logged.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.msg === "apollo.call");
    expect(lines[0]).toMatchObject({ endpoint: "people/bulk_match", status: 200, credits: 1, minuteLeft: 199, hourLeft: 380, dayLeft: 1900 });
    expect(typeof lines[0]!.durationMs).toBe("number");
    expect(lines[1]).toMatchObject({ endpoint: "users/search", status: 401 });
    expect(logged.join("\n")).not.toContain(KEY);
    expect(logged.join("\n")).toContain("[REDACTED]");
  });

  it("a response missing ids is a failed call, not empty data", async () => {
    const { c } = client([json({ created_contacts: [{ email: "no-id@x.example" }] })]);
    await expect(c.bulkCreateContacts({ run_dedupe: true, contacts: [{ email: "no-id@x.example" }] })).rejects.toThrow(/did not match the expected shape/);
  });
});

describe("rate limiter", () => {
  function limiter(plan: "basic" | "organization" = "basic", maxWaitMs = 10 * 60_000) {
    let now = 1_000_000;
    const sleeps: number[] = [];
    const l = new ApolloRateLimiter({ plan, headroom: 1, maxWaitMs, now: () => now, sleep: async (ms) => { sleeps.push(ms); now += ms; } });
    return { l, sleeps, advance: (ms: number) => (now += ms) };
  }

  it("lets a minute's allowance through, then waits for the next minute", async () => {
    const { l, sleeps } = limiter();
    for (let i = 0; i < 200; i++) await l.acquire("contacts/search", "general");
    expect(sleeps).toHaveLength(0);
    await l.acquire("contacts/search", "general");
    expect(sleeps).toEqual([60_000]);
  });

  it("keeps a separate budget per endpoint and per category", async () => {
    const { l, sleeps } = limiter();
    for (let i = 0; i < 200; i++) await l.acquire("contacts/search", "general");
    await l.acquire("emailer_messages/search", "general");
    await l.acquire("mixed_people/api_search", "search");
    expect(sleeps).toHaveLength(0);
    const u = l.usage().find((x) => x.endpoint === "mixed_people/api_search")!;
    expect(u.windows.hour.limit).toBe(6000);
    expect(l.usage().find((x) => x.endpoint === "contacts/search")!.windows.day.limit).toBe(2000);
  });

  it("gives up instead of sleeping for hours when the hourly budget is spent", async () => {
    const { l, advance } = limiter("basic", 5 * 60_000);
    for (let i = 0; i < 400; i++) {
      await l.acquire("email_accounts", "general");
      if (i % 100 === 99) advance(61_000); // stay under the per-minute limit
    }
    const err = await l.acquire("email_accounts", "general").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitWaitError);
    expect((err as RateLimitWaitError).window).toBe("hour");
  });

  it("trusts Apollo's headers over its own count", async () => {
    const { l, sleeps } = limiter();
    await l.acquire("users/search", "general");
    // Someone else on the team used most of this minute's allowance.
    l.observe("users/search", "general", new Headers({ "x-rate-limit-minute": "200", "x-minute-requests-left": "0" }));
    await l.acquire("users/search", "general");
    expect(sleeps).toHaveLength(1);
    // And picks up a higher real limit for the plan.
    l.observe("users/search", "general", new Headers({ "x-rate-limit-hourly": "600", "x-hourly-requests-left": "590" }));
    expect(l.usage().find((x) => x.endpoint === "users/search")!.windows.hour).toMatchObject({ limit: 600, used: 10 });
  });

  it("concurrent callers cannot both take the last slot", async () => {
    const { l, sleeps } = limiter();
    await Promise.all(Array.from({ length: 205 }, () => l.acquire("contacts/search", "general")));
    expect(sleeps.length).toBeGreaterThanOrEqual(1);
    expect(l.usage()[0]!.calls).toBe(205);
  });
});
