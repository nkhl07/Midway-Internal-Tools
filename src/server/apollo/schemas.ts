/**
 * Zod schemas for Apollo responses (see docs/apollo-notes.md).
 *
 * Apollo's response shapes drift, so every object is "loose" (unknown keys are
 * kept, not rejected) and almost every field is optional and nullable. Only the
 * fields we cannot work without (ids) are required. `parseApollo` logs unknown
 * keys once per endpoint instead of failing.
 */
import { z } from "zod";
import { log } from "@/server/log";

const str = z.string().nullish();
const num = z.number().nullish();
const bool = z.boolean().nullish();
/** Apollo sometimes returns numbers as strings (e.g. pagination.page). */
const numish = z.coerce.number().nullish();

export const PaginationSchema = z.looseObject({
  page: numish,
  per_page: numish,
  total_entries: numish,
  total_pages: numish,
});

// ── Company Search ───────────────────────────────────────────────────────────
export const OrganizationSchema = z.looseObject({
  id: z.string(),
  name: str,
  website_url: str,
  primary_domain: str,
  linkedin_url: str,
  founded_year: num,
  // Not in the documented search example; present on enrichment. Used when available.
  estimated_num_employees: num,
  industry: str,
  keywords: z.array(z.string()).nullish(),
  latest_funding_stage: str,
  total_funding: num,
  latest_funding_round_date: str,
});
export type ApolloOrganization = z.infer<typeof OrganizationSchema>;

export const CompanySearchResponseSchema = z.looseObject({
  pagination: PaginationSchema.nullish(),
  organizations: z.array(OrganizationSchema).nullish(),
  accounts: z.array(z.unknown()).nullish(),
});
export type CompanySearchResponse = z.infer<typeof CompanySearchResponseSchema>;

// ── People Search ────────────────────────────────────────────────────────────
export const PeopleSearchPersonSchema = z.looseObject({
  id: z.string(),
  first_name: str,
  last_name_obfuscated: str,
  title: str,
  last_refreshed_at: str,
  has_email: bool,
  organization: z
    .looseObject({
      // Undocumented; used only as a cross-check if Apollo happens to send it.
      id: str,
      name: str,
      has_employee_count: bool,
    })
    .nullish(),
});
export type ApolloSearchPerson = z.infer<typeof PeopleSearchPersonSchema>;

export const PeopleSearchResponseSchema = z.looseObject({
  total_entries: numish,
  people: z.array(PeopleSearchPersonSchema).nullish(),
});
export type PeopleSearchResponse = z.infer<typeof PeopleSearchResponseSchema>;

// ── People Enrichment ────────────────────────────────────────────────────────
export const MatchedPersonSchema = z.looseObject({
  id: z.string(),
  first_name: str,
  last_name: str,
  name: str,
  title: str,
  email: str,
  email_status: str,
  match_confidence: str,
  seniority: str,
  linkedin_url: str,
  organization_id: str,
  organization: OrganizationSchema.partial({ id: true }).nullish(),
});
export type ApolloMatchedPerson = z.infer<typeof MatchedPersonSchema>;

export const BulkMatchResponseSchema = z.looseObject({
  status: str,
  error_code: z.unknown().nullish(),
  error_message: str,
  total_requested_enrichments: num,
  unique_enriched_records: num,
  missing_records: num,
  credits_consumed: num,
  /** Unmatched entries come back as null, in request order. */
  matches: z.array(MatchedPersonSchema.nullable()).nullish(),
});
export type BulkMatchResponse = z.infer<typeof BulkMatchResponseSchema>;

// ── Contacts ─────────────────────────────────────────────────────────────────
export const ContactCampaignStatusSchema = z.looseObject({
  id: str,
  emailer_campaign_id: z.string(),
  /** active | failed | paused | finished */
  status: str,
  added_at: str,
  added_by_user_id: str,
  send_email_from_user_id: str,
  send_email_from_email_account_id: str,
  send_email_from_email_address: str,
  current_step_id: str,
  current_step_position: num,
  finished_at: str,
  paused_at: str,
  inactive_reason: str,
  failure_reason: str,
});
export type ApolloContactCampaignStatus = z.infer<typeof ContactCampaignStatusSchema>;

export const ContactSchema = z.looseObject({
  id: z.string(),
  first_name: str,
  last_name: str,
  name: str,
  title: str,
  email: str,
  email_status: str,
  email_unsubscribed: bool,
  person_id: str,
  organization_id: str,
  organization_name: str,
  owner_id: str,
  emailer_campaign_ids: z.array(z.string()).nullish(),
  contact_campaign_statuses: z.array(ContactCampaignStatusSchema).nullish(),
  created_at: str,
  updated_at: str,
  linkedin_url: str,
  organization: OrganizationSchema.partial({ id: true }).nullish(),
});
export type ApolloContact = z.infer<typeof ContactSchema>;

export const BulkCreateContactsResponseSchema = z.looseObject({
  created_contacts: z.array(ContactSchema).nullish(),
  existing_contacts: z.array(ContactSchema).nullish(),
});
export type BulkCreateContactsResponse = z.infer<typeof BulkCreateContactsResponseSchema>;

export const ContactSearchResponseSchema = z.looseObject({
  contacts: z.array(ContactSchema).nullish(),
  pagination: PaginationSchema.nullish(),
});
export type ContactSearchResponse = z.infer<typeof ContactSearchResponseSchema>;

// ── Sequences ────────────────────────────────────────────────────────────────
export const SequenceSchema = z.looseObject({
  id: z.string(),
  name: str,
  active: bool,
  archived: bool,
  num_steps: num,
  user_id: str,
  created_at: str,
  last_used_at: str,
  unique_scheduled: z.unknown().nullish(),
  unique_delivered: z.unknown().nullish(),
  unique_bounced: z.unknown().nullish(),
  unique_opened: z.unknown().nullish(),
  unique_replied: z.unknown().nullish(),
});
export type ApolloSequence = z.infer<typeof SequenceSchema>;

export const SequenceSearchResponseSchema = z.looseObject({
  pagination: PaginationSchema.nullish(),
  emailer_campaigns: z.array(SequenceSchema).nullish(),
});
export type SequenceSearchResponse = z.infer<typeof SequenceSearchResponseSchema>;

export const AddToSequenceResponseSchema = z.looseObject({
  contacts: z.array(ContactSchema).nullish(),
  /** contact id -> reason code. */
  skipped_contact_ids: z.record(z.string(), z.unknown()).nullish(),
  /** contact id -> { conflicting_sequence_id, conflicting_sequence_name } */
  skipped_contact_details: z.record(z.string(), z.unknown()).nullish(),
  emailer_campaign: SequenceSchema.partial({ id: true }).nullish(),
});
export type AddToSequenceResponse = z.infer<typeof AddToSequenceResponseSchema>;

export const RemoveOrStopResponseSchema = z.looseObject({
  contacts: z.array(ContactSchema).nullish(),
  num_contacts: z.unknown().nullish(),
  contact_statuses: z.unknown().nullish(),
  summary: str,
});
export type RemoveOrStopResponse = z.infer<typeof RemoveOrStopResponseSchema>;

export const ActivityFeedResponseSchema = z.looseObject({
  contact_id: str,
  events: z
    .array(
      z.looseObject({
        /** enrolled | paused | resumed | failed | completed | removed | replied */
        type: str,
        occurred_at: str,
        sequence_id: str,
        sequence_name: str,
        step_position: num,
        reason: str,
        emailer_message_id: str,
      }),
    )
    .nullish(),
});
export type ActivityFeedResponse = z.infer<typeof ActivityFeedResponseSchema>;

// ── Outreach emails ──────────────────────────────────────────────────────────
export const EmailerMessageSchema = z.looseObject({
  id: z.string(),
  emailer_campaign_id: str,
  emailer_step_id: str,
  campaign_position: num,
  campaign_name: str,
  contact_id: str,
  user_id: str,
  email_account_id: str,
  status: str,
  to_email: str,
  to_name: str,
  from_email: str,
  from_name: str,
  subject: str,
  body_text: str,
  due_at: str,
  completed_at: str,
  failed_at: str,
  failure_reason: str,
  not_sent_reason: str,
  bounce: bool,
  spam_blocked: bool,
  replied: bool,
  reply_class: str,
  created_at: str,
  // Only on /activities:
  num_opens: num,
  num_clicks: num,
  emailer_message_events: z.array(z.unknown()).nullish(),
});
export type ApolloEmailerMessage = z.infer<typeof EmailerMessageSchema>;

export const EmailerStepSchema = z.looseObject({
  id: z.string(),
  emailer_campaign_id: str,
  position: num,
});

export const EmailerMessageSearchResponseSchema = z.looseObject({
  emailer_messages: z.array(EmailerMessageSchema).nullish(),
  emailer_steps: z.array(EmailerStepSchema).nullish(),
  pagination: PaginationSchema.nullish(),
  num_fetch_result: z.unknown().nullish(),
});
export type EmailerMessageSearchResponse = z.infer<typeof EmailerMessageSearchResponseSchema>;

export const EmailerMessageActivitiesResponseSchema = z.looseObject({
  emailer_message: EmailerMessageSchema.nullish(),
  activities: z.array(z.unknown()).nullish(),
});
export type EmailerMessageActivitiesResponse = z.infer<typeof EmailerMessageActivitiesResponseSchema>;

// ── Workspace ────────────────────────────────────────────────────────────────
export const ApolloUserSchema = z.looseObject({
  id: z.string(),
  email: str,
  name: str,
  first_name: str,
  last_name: str,
  deleted: bool,
  should_include_unsubscribe_link: bool,
});
export type ApolloUser = z.infer<typeof ApolloUserSchema>;

export const UsersResponseSchema = z.looseObject({
  users: z.array(ApolloUserSchema).nullish(),
  pagination: PaginationSchema.nullish(),
});
export type UsersResponse = z.infer<typeof UsersResponseSchema>;

export const EmailAccountSchema = z.looseObject({
  id: z.string(),
  user_id: str,
  email: str,
  active: bool,
  default: bool,
  email_daily_threshold: num,
  max_outbound_emails_per_hour: num,
  revoked_at: str,
  inactive_reason: str,
});
export type ApolloEmailAccount = z.infer<typeof EmailAccountSchema>;

export const EmailAccountsResponseSchema = z.looseObject({
  email_accounts: z.array(EmailAccountSchema).nullish(),
});
export type EmailAccountsResponse = z.infer<typeof EmailAccountsResponseSchema>;

// ── Usage ────────────────────────────────────────────────────────────────────
const UsageWindowSchema = z.looseObject({ limit: num, consumed: num, left_over: num });
export const ApiUsageStatsResponseSchema = z.record(
  z.string(),
  z.looseObject({
    day: UsageWindowSchema.nullish(),
    hour: UsageWindowSchema.nullish(),
    minute: UsageWindowSchema.nullish(),
  }),
);
export type ApiUsageStatsResponse = z.infer<typeof ApiUsageStatsResponseSchema>;

export const CreditUsageStatsResponseSchema = z.looseObject({
  credit_usage_stats: z.record(z.string(), UsageWindowSchema).nullish(),
  current_credit_cycle: z.looseObject({ start_date: str, end_date: str }).nullish(),
});
export type CreditUsageStatsResponse = z.infer<typeof CreditUsageStatsResponseSchema>;

// ── Error body ───────────────────────────────────────────────────────────────
export const ApolloErrorBodySchema = z.looseObject({
  error_details: z
    .looseObject({ code: str, message: str, suggestions: z.unknown().nullish(), context: z.unknown().nullish() })
    .nullish(),
  // Legacy fields, removed by Apollo on 2027-02-16.
  error: z.unknown().nullish(),
  error_code: z.unknown().nullish(),
  message: z.unknown().nullish(),
});

// ── Parsing with unknown-key logging ─────────────────────────────────────────

/** Paths of keys present in `data` that the schema does not declare. */
export function findUnknownKeys(schema: z.ZodType, data: unknown, path = "", out: string[] = []): string[] {
  if (data === null || data === undefined || out.length > 50) return out;
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) {
    return findUnknownKeys(schema.unwrap() as z.ZodType, data, path, out);
  }
  if (schema instanceof z.ZodArray) {
    if (Array.isArray(data)) {
      // The first non-null element is representative.
      const first = data.find((x) => x !== null && x !== undefined);
      if (first !== undefined) findUnknownKeys(schema.element as z.ZodType, first, `${path}[]`, out);
    }
    return out;
  }
  if (schema instanceof z.ZodObject) {
    if (typeof data !== "object" || Array.isArray(data)) return out;
    const shape = schema.shape as Record<string, z.ZodType>;
    for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
      const child = shape[key];
      const childPath = path ? `${path}.${key}` : key;
      if (!child) out.push(childPath);
      else findUnknownKeys(child, value, childPath, out);
    }
  }
  return out;
}

const reportedUnknown = new Set<string>();

export class ApolloParseError extends Error {
  constructor(
    public readonly endpoint: string,
    public readonly issues: string,
  ) {
    super(`Apollo response for ${endpoint} did not match the expected shape: ${issues}`);
    this.name = "ApolloParseError";
  }
}

/**
 * Validate an Apollo response. Unknown keys are logged once per endpoint and kept.
 * A response missing something we cannot work without (an id) throws ApolloParseError,
 * which callers treat as a failed call, never as "no data".
 */
export function parseApollo<S extends z.ZodType>(schema: S, data: unknown, endpoint: string): z.infer<S> {
  const result = schema.safeParse(data);
  if (!result.success) {
    const issues = result.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".")}: ${i.message}`)
      .join("; ");
    log.error("apollo.parse_failed", { endpoint, issues });
    throw new ApolloParseError(endpoint, issues);
  }
  const unknown = findUnknownKeys(schema, data).filter((k) => !reportedUnknown.has(`${endpoint}:${k}`));
  if (unknown.length > 0) {
    for (const k of unknown) reportedUnknown.add(`${endpoint}:${k}`);
    log.debug("apollo.unknown_fields", { endpoint, fields: unknown });
  }
  return result.data;
}
