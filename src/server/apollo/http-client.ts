/**
 * The live Apollo client. See docs/apollo-notes.md for every path and parameter.
 *
 * - Auth: `x-api-key` header. The key never appears in a URL, a log line or an error.
 * - Every call goes through the per-endpoint rate limiter, is timed, and is logged
 *   as one JSON line: endpoint, status, duration, credits, remaining quota.
 * - 429: wait for `retry-after` (or back off from 60 s) and try again. A 429 means
 *   Apollo did not run the request, so this is safe for writes too.
 * - Network errors and 5xx: retried for reads only. For a write the outcome is
 *   unknown, so the error is passed up and the caller decides (enrollments stay
 *   PENDING and are settled by asking Apollo what happened).
 */
import type { z } from "zod";
import { log } from "@/server/log";
import {
  ApolloApiError,
  CREDIT_COST,
  type AddToSequenceInput,
  type ApolloClient,
  type BulkCreateContactsInput,
  type CompanySearchParams,
  type ContactSearchParams,
  type EmailerMessageSearchParams,
  type Paging,
  type PeopleSearchParams,
  type RemoveOrStopInput,
} from "./client";
import { ApolloRateLimiter, type ApolloPlan, type EndpointCategory } from "./rate-limiter";
import {
  ActivityFeedResponseSchema,
  AddToSequenceResponseSchema,
  ApiUsageStatsResponseSchema,
  ApolloErrorBodySchema,
  BulkCreateContactsResponseSchema,
  BulkMatchResponseSchema,
  CompanySearchResponseSchema,
  ContactSearchResponseSchema,
  CreditUsageStatsResponseSchema,
  EmailAccountsResponseSchema,
  EmailerMessageActivitiesResponseSchema,
  EmailerMessageSearchResponseSchema,
  parseApollo,
  PeopleSearchResponseSchema,
  RemoveOrStopResponseSchema,
  SequenceSearchResponseSchema,
  UsersResponseSchema,
} from "./schemas";

export const APOLLO_BASE_URL = "https://api.apollo.io/api/v1";

type QueryValue = string | number | boolean | null | undefined | readonly (string | number)[];
export type Query = Record<string, QueryValue>;

/** Apollo's convention: arrays repeat the key with a "[]" suffix; null and undefined are omitted. */
export function buildQuery(params: Query): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value as readonly (string | number)[]) parts.push(`${encodeURIComponent(`${key}[]`)}=${encodeURIComponent(String(item))}`);
    } else {
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value as string | number | boolean))}`);
    }
  }
  return parts.join("&");
}

type RequestSpec<S extends z.ZodType> = {
  /** Name used for the rate-limit bucket, logs and usage stats, e.g. "contacts/bulk_create". */
  endpoint: string;
  method: "GET" | "POST";
  path: string;
  category: EndpointCategory;
  schema: S;
  query?: Query;
  body?: unknown;
  /** True for calls that change state at Apollo: never retried after an unknown outcome. */
  write?: boolean;
  /** Credits this call is expected to cost, or a function of the parsed response. */
  credits?: number | ((data: z.infer<S>) => number);
};

export type HttpApolloOptions = {
  apiKey: string;
  plan: ApolloPlan;
  baseUrl?: string;
  fetch?: typeof fetch;
  limiter?: ApolloRateLimiter;
  timeoutMs?: number;
  /** Attempts for a rate-limited call, and for a failed read. */
  maxAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
};

export class HttpApolloClient implements ApolloClient {
  readonly kind = "live" as const;
  readonly limiter: ApolloRateLimiter;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: HttpApolloOptions) {
    if (!opts.apiKey) throw new Error("HttpApolloClient needs an API key");
    this.apiKey = opts.apiKey;
    this.baseUrl = (opts.baseUrl ?? APOLLO_BASE_URL).replace(/\/$/, "");
    this.fetchImpl = opts.fetch ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxAttempts = opts.maxAttempts ?? 4;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.limiter = opts.limiter ?? new ApolloRateLimiter({ plan: opts.plan, sleep: this.sleep });
  }

  private async request<S extends z.ZodType>(spec: RequestSpec<S>): Promise<z.infer<S>> {
    const qs = spec.query ? buildQuery(spec.query) : "";
    const url = `${this.baseUrl}${spec.path}${qs ? `?${qs}` : ""}`;

    for (let attempt = 1; ; attempt++) {
      await this.limiter.acquire(spec.endpoint, spec.category);
      const started = Date.now();
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method: spec.method,
          headers: {
            "x-api-key": this.apiKey,
            accept: "application/json",
            "cache-control": "no-cache",
            ...(spec.body !== undefined ? { "content-type": "application/json" } : {}),
          },
          body: spec.body !== undefined ? JSON.stringify(spec.body) : undefined,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const durationMs = Date.now() - started;
        log.warn("apollo.call", { endpoint: spec.endpoint, method: spec.method, status: "network_error", durationMs, attempt, error: message });
        if (!spec.write && attempt < this.maxAttempts) {
          await this.sleep(backoffMs(attempt, 1_000));
          continue;
        }
        throw new ApolloApiError(spec.endpoint, 0, "NETWORK_ERROR", message);
      }

      const durationMs = Date.now() - started;
      this.limiter.observe(spec.endpoint, spec.category, res.headers);
      const quota = {
        minuteLeft: headerNumber(res.headers, "x-minute-requests-left"),
        hourLeft: headerNumber(res.headers, "x-hourly-requests-left"),
        dayLeft: headerNumber(res.headers, "x-24-hour-requests-left"),
      };

      if (res.ok) {
        const json = await readJson(res);
        const data = parseApollo(spec.schema, json, spec.endpoint);
        const credits = typeof spec.credits === "function" ? spec.credits(data) : (spec.credits ?? 0);
        log.info("apollo.call", { endpoint: spec.endpoint, method: spec.method, status: res.status, durationMs, credits, attempt, ...quota });
        return data;
      }

      const { code, message } = parseError(await readJson(res), res.status);
      const retryAfter = headerNumber(res.headers, "retry-after") ?? undefined;
      log.warn("apollo.call", { endpoint: spec.endpoint, method: spec.method, status: res.status, durationMs, credits: 0, attempt, code, error: message, retryAfter, ...quota });

      if (res.status === 429) {
        const waitMs = retryAfter !== undefined ? retryAfter * 1000 : backoffMs(attempt, 60_000);
        this.limiter.penalize(spec.endpoint, spec.category, waitMs);
        if (attempt < this.maxAttempts) continue; // acquire() waits out the penalty (or gives up if it is too long)
        throw new ApolloApiError(spec.endpoint, 429, code, message, retryAfter);
      }
      if (res.status >= 500 && !spec.write && attempt < this.maxAttempts) {
        await this.sleep(backoffMs(attempt, 2_000));
        continue;
      }
      throw new ApolloApiError(spec.endpoint, res.status, code, message, retryAfter);
    }
  }

  // ── Search and enrich ──────────────────────────────────────────────────────

  searchCompanies(p: CompanySearchParams) {
    return this.request({
      endpoint: "mixed_companies/search",
      method: "POST",
      path: "/mixed_companies/search",
      category: "search",
      schema: CompanySearchResponseSchema,
      credits: CREDIT_COST.searchCompanies,
      query: {
        organization_num_employees_ranges: p.organization_num_employees_ranges,
        organization_locations: p.organization_locations,
        organization_not_locations: p.organization_not_locations,
        organization_industries: p.organization_industries,
        q_organization_keyword_tags: p.q_organization_keyword_tags,
        q_not_organization_keyword_tags: p.q_not_organization_keyword_tags,
        not_organization_websites_list: p.not_organization_websites_list,
        organization_ids: p.organization_ids,
        "latest_funding_date_range[min]": p.latest_funding_date_range_min,
        "latest_funding_date_range[max]": p.latest_funding_date_range_max,
        "total_funding_range[min]": p.total_funding_range_min,
        "total_funding_range[max]": p.total_funding_range_max,
        "revenue_range[min]": p.revenue_range_min,
        "revenue_range[max]": p.revenue_range_max,
        page: p.page,
        per_page: p.per_page,
      },
    });
  }

  searchPeople(p: PeopleSearchParams) {
    return this.request({
      endpoint: "mixed_people/api_search",
      method: "POST",
      path: "/mixed_people/api_search",
      category: "search",
      schema: PeopleSearchResponseSchema,
      query: {
        organization_ids: p.organization_ids,
        person_seniorities: p.person_seniorities,
        person_titles: p.person_titles,
        include_similar_titles: p.include_similar_titles,
        person_not_titles: p.person_not_titles,
        person_locations: p.person_locations,
        q_keywords: p.q_keywords,
        contact_email_status: p.contact_email_status,
        organization_num_employees_ranges: p.organization_num_employees_ranges,
        page: p.page,
        per_page: p.per_page,
      },
    });
  }

  async bulkMatchPeople(personIds: string[]) {
    if (personIds.length > 10) throw new Error("bulk_match accepts at most 10 people per call");
    return this.request({
      endpoint: "people/bulk_match",
      method: "POST",
      path: "/people/bulk_match",
      category: "enrichment",
      schema: BulkMatchResponseSchema,
      // Business emails only: never reveal personal emails or phone numbers, never run waterfall.
      query: { reveal_personal_emails: false, reveal_phone_number: false },
      body: { details: personIds.map((id) => ({ id })) },
      credits: (d) => d.credits_consumed ?? (d.matches ?? []).filter((m) => m !== null).length * CREDIT_COST.bulkMatchPeople,
    });
  }

  // ── Contacts ───────────────────────────────────────────────────────────────

  async bulkCreateContacts(input: BulkCreateContactsInput) {
    if (input.contacts.length > 100) throw new Error("bulk_create accepts at most 100 contacts per call");
    return this.request({
      endpoint: "contacts/bulk_create",
      method: "POST",
      path: "/contacts/bulk_create",
      category: "general",
      schema: BulkCreateContactsResponseSchema,
      write: true,
      body: { contacts: input.contacts, run_dedupe: input.run_dedupe, ...(input.owner_id ? { owner_id: input.owner_id } : {}) },
    });
  }

  searchContacts(p: ContactSearchParams) {
    return this.request({
      endpoint: "contacts/search",
      method: "POST",
      path: "/contacts/search",
      category: "general",
      schema: ContactSearchResponseSchema,
      body: stripUndefined({ q_keywords: p.q_keywords, sort_by_field: p.sort_by_field, sort_ascending: p.sort_ascending, page: p.page, per_page: p.per_page }),
    });
  }

  // ── Sequences ──────────────────────────────────────────────────────────────

  searchSequences(p: Paging & { q_name?: string }) {
    return this.request({
      endpoint: "emailer_campaigns/search",
      method: "POST",
      path: "/emailer_campaigns/search",
      category: "general",
      schema: SequenceSearchResponseSchema,
      query: { q_name: p.q_name, page: p.page, per_page: p.per_page },
    });
  }

  addContactsToSequence(input: AddToSequenceInput) {
    return this.request({
      endpoint: "emailer_campaigns/add_contact_ids",
      method: "POST",
      path: `/emailer_campaigns/${encodeURIComponent(input.sequence_id)}/add_contact_ids`,
      category: "general",
      schema: AddToSequenceResponseSchema,
      write: true,
      query: {
        emailer_campaign_id: input.sequence_id,
        contact_ids: input.contact_ids,
        send_email_from_email_account_id: input.send_email_from_email_account_id,
        user_id: input.user_id,
        sequence_active_in_other_campaigns: input.sequence_active_in_other_campaigns,
        sequence_finished_in_other_campaigns: input.sequence_finished_in_other_campaigns,
        sequence_same_company_in_same_campaign: input.sequence_same_company_in_same_campaign,
        sequence_unverified_email: input.sequence_unverified_email,
        sequence_no_email: input.sequence_no_email,
        sequence_job_change: input.sequence_job_change,
      },
    });
  }

  removeOrStopContacts(input: RemoveOrStopInput) {
    return this.request({
      endpoint: "emailer_campaigns/remove_or_stop_contact_ids",
      method: "POST",
      path: "/emailer_campaigns/remove_or_stop_contact_ids",
      category: "general",
      schema: RemoveOrStopResponseSchema,
      write: true,
      query: { emailer_campaign_ids: input.emailer_campaign_ids, contact_ids: input.contact_ids, mode: input.mode },
    });
  }

  getContactSequenceActivity(input: { contact_id: string; sequence_id?: string }) {
    return this.request({
      endpoint: "emailer_campaigns/activity_feed",
      method: "POST",
      path: "/emailer_campaigns/activity_feed",
      category: "general",
      schema: ActivityFeedResponseSchema,
      body: stripUndefined({ contact_id: input.contact_id, sequence_id: input.sequence_id, per_page: 50 }),
    });
  }

  // ── Outreach emails ────────────────────────────────────────────────────────

  searchEmailerMessages(p: EmailerMessageSearchParams) {
    return this.request({
      endpoint: "emailer_messages/search",
      method: "GET",
      path: "/emailer_messages/search",
      category: "general",
      schema: EmailerMessageSearchResponseSchema,
      query: {
        emailer_campaign_ids: p.emailer_campaign_ids,
        user_ids: p.user_ids,
        emailer_message_stats: p.emailer_message_stats,
        emailer_message_reply_classes: p.emailer_message_reply_classes,
        emailer_message_date_range_mode: p.emailer_message_date_range_mode,
        "emailer_message_date_range[min]": p.emailer_message_date_range_min,
        "emailer_message_date_range[max]": p.emailer_message_date_range_max,
        q_keywords: p.q_keywords,
        page: p.page,
        per_page: p.per_page,
      },
    });
  }

  getEmailerMessageActivities(messageId: string) {
    return this.request({
      endpoint: "emailer_messages/activities",
      method: "GET",
      path: `/emailer_messages/${encodeURIComponent(messageId)}/activities`,
      category: "general",
      schema: EmailerMessageActivitiesResponseSchema,
    });
  }

  // ── Workspace ──────────────────────────────────────────────────────────────

  listUsers(p: Paging = {}) {
    return this.request({
      endpoint: "users/search",
      method: "GET",
      path: "/users/search",
      category: "general",
      schema: UsersResponseSchema,
      query: { page: p.page, per_page: p.per_page },
    });
  }

  listEmailAccounts() {
    return this.request({ endpoint: "email_accounts", method: "GET", path: "/email_accounts", category: "general", schema: EmailAccountsResponseSchema });
  }

  // ── Usage ──────────────────────────────────────────────────────────────────

  getApiUsageStats() {
    return this.request({
      endpoint: "usage_stats/api_usage_stats",
      method: "POST",
      path: "/usage_stats/api_usage_stats",
      category: "general",
      schema: ApiUsageStatsResponseSchema,
    });
  }

  getCreditUsageStats() {
    return this.request({
      endpoint: "usage_stats/credit_usage_stats",
      method: "POST",
      path: "/usage_stats/credit_usage_stats",
      category: "general",
      schema: CreditUsageStatsResponseSchema,
    });
  }
}

function stripUndefined<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function headerNumber(headers: Headers, name: string): number | null {
  const raw = headers.get(name);
  if (raw === null || raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { error: text.slice(0, 300) };
  }
}

/** Apollo has two error shapes; read the new one first, then the legacy one. */
function parseError(json: unknown, status: number): { code: string | undefined; message: string } {
  const parsed = ApolloErrorBodySchema.safeParse(json);
  if (!parsed.success) return { code: undefined, message: `HTTP ${status}` };
  const b = parsed.data;
  const legacy = [b.error, b.message].find((v) => typeof v === "string") as string | undefined;
  return {
    code: b.error_details?.code ?? (typeof b.error_code === "string" ? b.error_code : undefined),
    message: b.error_details?.message ?? legacy ?? `HTTP ${status}`,
  };
}

/** Exponential backoff with jitter. */
function backoffMs(attempt: number, baseMs: number): number {
  const exp = baseMs * 2 ** (attempt - 1);
  return Math.round(exp * (0.75 + Math.random() * 0.5));
}
