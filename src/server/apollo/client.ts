/**
 * The one interface the app uses to talk to Apollo. Three implementations:
 *   - HttpApolloClient  (live API)
 *   - MockApolloClient  (fixtures; dev and tests)
 *   - DryRunApolloClient (wraps another client; logs writes instead of sending them)
 *
 * Parameter names mirror Apollo's (without the "[]" suffix the HTTP client adds),
 * and every method returns the Zod-parsed Apollo response shape.
 */
import type {
  ActivityFeedResponse,
  AddToSequenceResponse,
  ApiUsageStatsResponse,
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

export const SENIORITIES = [
  "owner", "founder", "c_suite", "partner", "vp", "head", "director", "manager", "senior", "entry", "intern",
] as const;
export type Seniority = (typeof SENIORITIES)[number];

export type Paging = { page?: number; per_page?: number };

export type CompanySearchParams = Paging & {
  /** "min,max" strings, e.g. ["11,200"]. */
  organization_num_employees_ranges?: string[];
  organization_locations?: string[];
  organization_not_locations?: string[];
  organization_industries?: string[];
  q_organization_keyword_tags?: string[];
  q_not_organization_keyword_tags?: string[];
  not_organization_websites_list?: string[];
  organization_ids?: string[];
  latest_funding_date_range_min?: string;
  latest_funding_date_range_max?: string;
  total_funding_range_min?: number;
  total_funding_range_max?: number;
  revenue_range_min?: number;
  revenue_range_max?: number;
};

export type PeopleSearchParams = Paging & {
  organization_ids?: string[];
  person_seniorities?: Seniority[];
  person_titles?: string[];
  include_similar_titles?: boolean;
  person_not_titles?: string[];
  person_locations?: string[];
  q_keywords?: string;
  contact_email_status?: string[];
  organization_num_employees_ranges?: string[];
};

export type NewContact = {
  first_name?: string;
  last_name?: string;
  email: string;
  title?: string;
  organization_name?: string;
  organization_id?: string;
  linkedin_url?: string;
};

export type BulkCreateContactsInput = {
  /** Max 100. */
  contacts: NewContact[];
  /** We always send true: matched contacts are returned as existing, not duplicated. */
  run_dedupe: boolean;
  /** Apollo user who owns the new contacts. */
  owner_id?: string;
};

export type AddToSequenceInput = {
  sequence_id: string;
  contact_ids: string[];
  send_email_from_email_account_id: string;
  /** Apollo user credited with the enrollment. */
  user_id?: string;
  // All of these default to false at Apollo. We send them explicitly as false.
  sequence_active_in_other_campaigns: boolean;
  sequence_finished_in_other_campaigns: boolean;
  sequence_same_company_in_same_campaign: boolean;
  sequence_unverified_email: boolean;
  sequence_no_email: boolean;
  sequence_job_change: boolean;
};

export type RemoveOrStopInput = {
  emailer_campaign_ids: string[];
  contact_ids: string[];
  mode: "stop" | "remove" | "mark_as_finished";
};

export type ContactSearchParams = Paging & {
  q_keywords?: string;
  sort_by_field?: "contact_updated_at" | "contact_created_at" | "contact_last_activity_date";
  sort_ascending?: boolean;
};

export const MESSAGE_STATS = [
  "delivered", "scheduled", "drafted", "not_opened", "opened", "clicked",
  "unsubscribed", "demoed", "bounced", "spam_blocked", "failed_other",
] as const;
export type MessageStat = (typeof MESSAGE_STATS)[number];

export type EmailerMessageSearchParams = Paging & {
  emailer_campaign_ids?: string[];
  user_ids?: string[];
  emailer_message_stats?: MessageStat[];
  emailer_message_reply_classes?: string[];
  emailer_message_date_range_mode?: "due_at" | "completed_at";
  /** YYYY-MM-DD */
  emailer_message_date_range_min?: string;
  /** YYYY-MM-DD */
  emailer_message_date_range_max?: string;
  q_keywords?: string;
};

export interface ApolloClient {
  readonly kind: "live" | "mock" | "dry-run";

  // Search and enrich
  searchCompanies(params: CompanySearchParams): Promise<CompanySearchResponse>;
  searchPeople(params: PeopleSearchParams): Promise<PeopleSearchResponse>;
  /** Up to 10 Apollo person ids. Never reveals personal emails or phone numbers. */
  bulkMatchPeople(personIds: string[]): Promise<BulkMatchResponse>;

  // Contacts
  bulkCreateContacts(input: BulkCreateContactsInput): Promise<BulkCreateContactsResponse>;
  searchContacts(params: ContactSearchParams): Promise<ContactSearchResponse>;

  // Sequences
  searchSequences(params: Paging & { q_name?: string }): Promise<SequenceSearchResponse>;
  addContactsToSequence(input: AddToSequenceInput): Promise<AddToSequenceResponse>;
  removeOrStopContacts(input: RemoveOrStopInput): Promise<RemoveOrStopResponse>;
  getContactSequenceActivity(input: { contact_id: string; sequence_id?: string }): Promise<ActivityFeedResponse>;

  // Outreach emails
  searchEmailerMessages(params: EmailerMessageSearchParams): Promise<EmailerMessageSearchResponse>;
  getEmailerMessageActivities(messageId: string): Promise<EmailerMessageActivitiesResponse>;

  // Workspace
  listUsers(params?: Paging): Promise<UsersResponse>;
  listEmailAccounts(): Promise<EmailAccountsResponse>;

  // Usage
  getApiUsageStats(): Promise<ApiUsageStatsResponse>;
  getCreditUsageStats(): Promise<CreditUsageStatsResponse>;
}

/** Methods that change state at Apollo. DRY_RUN replaces exactly these. */
export const WRITE_METHODS = ["bulkCreateContacts", "addContactsToSequence", "removeOrStopContacts"] as const;

/** Credits each call is documented to cost (docs/apollo-notes.md section 2). */
export const CREDIT_COST = {
  /** per page */
  searchCompanies: 1,
  /** per matched person with data */
  bulkMatchPeople: 1,
} as const;

export class ApolloApiError extends Error {
  constructor(
    public readonly endpoint: string,
    public readonly status: number,
    /** Apollo's structured code, e.g. AUTH.AUTHORIZATION.ENDPOINT_ACCESS_DENIED */
    public readonly code: string | undefined,
    message: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(`Apollo ${endpoint} failed (${status}${code ? ` ${code}` : ""}): ${message}`);
    this.name = "ApolloApiError";
  }
  get isRateLimit(): boolean {
    return this.status === 429;
  }
}
