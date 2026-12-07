# Apollo API notes

Read from https://docs.apollo.io on 2026-12-07 (the `.md` variant of each reference page, plus `llms.txt` as the index). Nothing here has been tried against a live key yet. Items marked **UNCONFIRMED** were not stated on the page and must be checked with a real key in build step 4 to 6.

## 1. What differs from the brief

| # | Brief said | Docs say | Effect on the build |
|---|---|---|---|
| 1 | People Search returns people we can upsert with their company | Each person has only `id`, `first_name`, `last_name_obfuscated`, `title`, `has_*` flags and `organization.name`. No last name, no org id, no domain, no employee count, no seniority, no LinkedIn URL | Sourcing has to start from Company Search (which returns org id and domain), then search people per company. See section 4 |
| 2 | Funding stage or founded-year filter on People Search | Neither exists on People Search. Company Search has funding **amount** and **date** range filters and keyword tags, but no funding-stage or founded-year filter. `founded_year` is returned on company records, `latest_funding_stage` only by Company Enrichment (1 credit) | Startup filter = Company Search filters (funding ranges, keyword tags, industries) plus a post-filter on `founded_year` |
| 3 | Keyword tags filter on People Search | `q_organization_keyword_tags[]` exists only on Company Search. People Search has free-text `q_keywords` | Same: tags go on the company step |
| 4 | Bulk enrichment size not stated | Max **10** people per `bulk_match` call | 1,000 prospects = 100 calls. Fine under the enrichment limit |
| 5 | `run_dedupe=true` dedupes by email | It matches on id, CRM ids, `person_id`, email, then **name + company**. On single create a match **overwrites** the existing contact's fields (email included). Bulk create never overwrites | Use only `contacts/bulk_create`; never the single-create endpoint |
| 6 | Enrollment path | Confirmed, and it is the one endpoint documented as master-key-only. All flags are **query** params on a POST | Master key needed |
| 7 | Stop endpoint | `POST /emailer_campaigns/remove_or_stop_contact_ids` with `mode` = `stop`, `remove` or `mark_as_finished`. Response can show `"loading"` counts, so it may finish asynchronously | Confirm the stop on the next sync before showing it as done |
| 8 | `emailer_messages/search` filters by "statuses" | The filter is `emailer_message_stats[]`. There is **no updated-since filter and no sort**. Only a date range on `due_at` or `completed_at`, to the day | Incremental sync uses a rolling date window plus stat filters. See section 5 |
| 9 | `/activities` gives open, click and reply detail | It gives `num_opens` and `num_clicks` counts. No per-open or per-click **timestamps** are documented anywhere | `openedAt` / `clickedAt` = time our sync first saw the event (up to 10 min late) |
| 10 | About 600 calls/hour | Limits are per team, per endpoint, in three windows. 600/hour is the Organization plan. Basic and Professional get **400/hour and 2,000/day** per endpoint | Sync must be budgeted per endpoint. Calling `/activities` once per message does not scale |
| 11 | No webhooks for email events | Confirmed: none documented. The only webhook is `webhook_url` for async enrichment results | Polling only |
| 12 | Not mentioned | An API key "acts as your workspace's longest-standing active admin", not as the member | Pass `owner_id` on contact create and `user_id` on enroll so Apollo attributes records to the right member |
| 13 | Not mentioned | New endpoints useful to us: Get Contact Sequence Activity, Get Email Content, View Credit Usage Stats, Query Analytics Report | Used in sync and admin. See sections 5 and 6 |
| 14 | Template bodies for the opt-out check | No documented way to **read** a sequence's template bodies. Sent messages do carry `body_text` / `body_html` | Check opt-out text on the emails actually sent, per sequence |

## 2. Shared rules

**Base URL**: `https://api.apollo.io/api/v1`

**Auth**: header `x-api-key: <key>`. OAuth bearer tokens are for Apollo partners only. Keys are created at Settings > Integrations > API Keys by an admin. A key is either scoped (a chosen list of endpoints) or a master key ("Set as master key gives a key access to every endpoint"). Each endpoint page lists `api/v1/<path>` **or** `Master API key` as acceptable; only *Add Contacts to a Sequence* and *Check Email Stats* are documented as master-only. We will use one master key in `APOLLO_API_KEY`.

- `GET /auth/health` returns `{"healthy": true, "is_logged_in": true}` for a good key.
- `GET /users/api_profile` returns the user the key acts as.

**Plans**: "All pricing plans include at least basic access to the Apollo API, but more advanced functionality is only available on certain plans." Sequence search, contact search and company search show a 403 "only available to Apollo users on paid plans". No full per-plan endpoint list is published. **UNCONFIRMED** which plan tier unlocks the sequence endpoints.

**No sandbox**: every call hits live data. This is why the mock client and `DRY_RUN` exist.

**Errors**: new shape is `error_details: { code, message, suggestions, context }` with codes like `AUTH.AUTHORIZATION.ENDPOINT_ACCESS_DENIED`. "Branch your code on this, not on the message." Legacy top-level `error` / `error_code` / `message` fields are removed on 2027-02-16. Several 422s still return a bare `{"error": "..."}`. Parse both.

| Status | Code | Meaning |
|---|---|---|
| 401 | `AUTH.AUTHENTICATION.API_KEY_INVALID` | Bad or missing key |
| 403 | `AUTH.AUTHORIZATION.ENDPOINT_ACCESS_DENIED` | Key lacks this endpoint (needs master key or scope) |
| 403 | `AUTH.AUTHORIZATION.API_ACCESS_NOT_ENABLED` | Plan has no API access |
| 409 | `DEDUPLICATION.CONFLICT.CONTACTS_MERGE_IN_PROGRESS` | Contact merge running |
| 422 | various | Validation, e.g. page × per_page over 50,000 |
| 429 | `USAGE.RATE_LIMIT.API_RATE_LIMIT_EXCEEDED` | Limit hit; `context.window.value` is `minute`, `hour` or `day` |
| 429 | `USAGE.RATE_LIMIT.PLATFORM_RATE_LIMIT` | Apollo-wide load; retry after 60 s, no `retry-after` header |

### Rate limits

"Every limit is: Per team, not per API key or per user", per endpoint, and "enforced in three windows at once: per minute, per hour, and per day". Windows are fixed and open on the first request.

| Plan | General endpoints (min / hour / day) | Search endpoints¹ | Enrichment endpoints² |
|---|---|---|---|
| Free | 50 / 200 / 600 | 50 / 200 / 600 | 50 / 200 / 600 (bulk: 20 / 100) |
| Basic | 200 / 400 / 2,000 | 200 / 6,000 / 50,000 | 1,000 per min, no hourly or daily limit |
| Professional | 200 / 400 / 2,000 | 200 / 6,000 / 50,000 | 1,000 per min, no hourly or daily limit |
| Organization | 200 / 600 / 6,000 | 200 / 6,000 / 50,000 | 1,000 per min, no hourly or daily limit |

¹ People Search, Company Search, News Articles Search. ² `people/match`, `people/bulk_match`, company enrichment.

Contacts, sequences, emailer messages, users and email accounts are not named on the page; they fall under "general". Query Analytics Report is 5 per hour. Legacy plans may differ.

Response headers on every limited call: `x-rate-limit-minute`, `x-rate-limit-hourly`, `x-rate-limit-24-hour` (limits); `x-minute-usage`, `x-hourly-usage`, `x-24-hour-usage` (used); `x-minute-requests-left`, `x-hourly-requests-left`, `x-24-hour-requests-left` (remaining); `retry-after` in seconds on a 429.

**Throttle design**: one token bucket per endpoint, seeded from the plan table and corrected from these headers after every response. On 429, wait `retry-after` if present, else exponential backoff with jitter starting at 60 s.

### Credits

"Endpoints that create, update, list, or manage records consume 0 credits." Only these cost credits among the ones we use:

| Endpoint | Cost |
|---|---|
| People Enrichment, Bulk People Enrichment | 1 credit per person when an email or demographics are found, +8 if a mobile phone is returned. 0 if nothing is found. We never request phones, so 1 per person |
| Company Search | 1 credit per page (up to 100 companies) |
| Company Enrichment | 1 credit per company (we avoid it) |
| People Search, contacts, sequences, emailer messages, users, email accounts, usage stats | 0 |

## 3. Endpoints

Unless noted, parameters are sent as **query** parameters even on POST, array names keep their `[]` suffix, and search endpoints have a "display limit of 50,000 records (100 records per page, up to 500 pages)".

### 3.1 People Search

`POST /mixed_people/api_search`. 0 credits. Search rate limits. Scoped key or master. "This endpoint doesn't return email addresses or phone numbers." Free accounts need a work-email registration.

Filters (all optional):

| Group | Parameters |
|---|---|
| Person | `person_titles[]`, `include_similar_titles` (bool), `person_not_titles[]`, `person_not_past_titles[]`, `q_person_name`, `q_keywords` (free text), `person_locations[]`, `person_not_locations[]`, `contact_email_status[]` (`verified`, `unverified`, `likely to engage`, `unavailable`) |
| Seniority | `person_seniorities[]`: `owner`, `founder`, `c_suite`, `partner`, `vp`, `head`, `director`, `manager`, `senior`, `entry`, `intern` |
| Company | `organization_ids[]`, `q_organization_domains_list[]` (up to 1,000), `not_organization_websites_list[]`, `organization_num_employees_ranges[]` (`"min,max"`), `organization_locations[]`, `organization_not_locations[]`, `organization_industries[]`, `organization_industry_tag_ids[]`, `organization_not_industry_tag_ids[]`, NAICS and SIC include/exclude lists, `revenue_range[min]`, `revenue_range[max]`, `lookalike_organization_ids[]` (max 5) |
| Technology, hiring, growth | `currently_using_all_of_technology_uids[]`, `currently_using_any_of_technology_uids[]`, `currently_not_using_any_of_technology_uids[]`, `q_organization_job_titles[]`, `organization_job_locations[]`, `organization_num_jobs_range[min/max]`, `organization_job_posted_at_range[min/max]`, `organization_headcount_growth_past_n_months` (6, 12, 24), `organization_headcount_growth_range[min/max]` |
| Paging | `page`, `per_page` (100 max, 500 pages) |

Titles in `person_titles[]` plus `person_not_titles[]` must total under 100 or the call returns 422.

**Not available as filters**: funding stage, founded year, organization keyword tags.

Response: `total_entries`, `people[]`. Each person: `id`, `first_name`, `last_name_obfuscated` (first two characters, asterisks, last character), `title`, `last_refreshed_at`, `has_email`, `has_city`, `has_state`, `has_country`, `has_direct_phone`, `organization { name, has_industry, has_phone, has_city, has_state, has_country, has_zip_code, has_revenue, has_employee_count }`.

**UNCONFIRMED**: whether a live response also carries an organization id. The documented schema does not show one, so the design does not rely on it.

### 3.2 Company Search

`POST /mixed_companies/search`. **1 credit per page**, up to 100 per page. Search rate limits. Paid plans only.

Filters: `organization_num_employees_ranges[]`, `organization_locations[]`, `organization_not_locations[]`, `organization_industries[]`, `organization_industry_tag_ids[]` (and `not`), NAICS and SIC lists, `revenue_range[min/max]`, `q_organization_keyword_tags[]`, `q_not_organization_keyword_tags[]` (up to 150), `q_organization_name`, `q_organization_domains_list[]`, `not_organization_websites_list[]`, `organization_ids[]`, `latest_funding_amount_range[min/max]`, `total_funding_range[min/max]`, `latest_funding_date_range[min/max]`, `currently_using_any_of_technology_uids[]`, hiring and headcount-growth filters as above, `lookalike_organization_ids[]`, `page`, `per_page`.

Response: `pagination { page, per_page, total_entries, total_pages }`, `organizations[]`, `accounts[]`, plus `breadcrumbs`, `partial_results_only`, `num_fetch_result` and similar. Each organization in the example: `id`, `name`, `website_url`, `primary_domain`, `linkedin_url`, `founded_year`, `phone`, `naics_codes`, `sic_codes`, `owned_by_organization_id`. Industry, employee count and funding fields do **not** appear in the search example.

### 3.3 Company Enrichment (avoided)

`GET /organizations/enrich` with `domain` (or `linkedin_url`, `name`, `website`). 1 credit per company. Returns `industry`, `estimated_num_employees`, `latest_funding_stage`, `total_funding`, `founded_year`, `keywords` and more. We do not need it: People Enrichment already returns the person's organization object.

### 3.4 People Enrichment

`POST /people/match` (one person) and `POST /people/bulk_match` (up to **10**). 1 credit per person with data found. Enrichment rate limits.

- Identifiers per person: `id` (Apollo person id), or `first_name` + `last_name` + `organization_name`/`domain`, `email`, `hashed_email`, `linkedin_url`. We send `id`.
- Flags (query, all default `false`): `reveal_personal_emails`, `reveal_phone_number`, `run_waterfall_email`, `run_waterfall_phone`, `webhook_url`, `poll_only`. We send `reveal_personal_emails=false` and `reveal_phone_number=false` explicitly and never use waterfall.
- Bulk body: `{ "details": [ { "id": "..." }, ... ] }`.
- Bulk response: `status`, `total_requested_enrichments`, `unique_enriched_records`, `missing_records`, `credits_consumed` (can be fractional), `matches[]`. "Unmatched entries are returned as `null`."
- Person object: `id`, `first_name`, `last_name`, `name`, `title`, `email`, `email_status`, `match_confidence` (`high`, `medium`, `low`, `none`), `seniority`, `departments`, `linkedin_url`, `organization_id`, `organization { ... }`, `employment_history`, location fields.

**UNCONFIRMED**: the full list of `email_status` values (schema is a plain string; the example shows `verified`). We treat exactly `verified` as verified and store any other value as-is.

### 3.5 Contacts

**Create (bulk)**: `POST /contacts/bulk_create`. JSON body. 0 credits. General rate limits.

- `contacts` (required, max 100): each with `first_name`, `last_name`, `email`, `title`, `organization_name`, `organization_id`, `account_id`, `linkedin_url`, `contact_stage_id`, `typed_custom_fields`, and CRM id fields.
- `run_dedupe` (bool, default `false`): "When false (default), creates duplicates". When `true`, matches go to `existing_contacts` and are **not modified**.
- `owner_id` (optional, applies to all; defaults to the key's acting user), `append_label_names[]`.
- Response: `created_contacts[]` and `existing_contacts[]`, each with `id`, names, `email`, `title`, `owner_id`, timestamps.
- No `person_id` request field is documented, so a contact cannot be created from a person id alone. We send name, email, title and organization from our enriched Prospect.

**Create (single)**: `POST /contacts`. Same fields. With `run_dedupe=true` a match is **updated in place** and can have its email overwritten, and the response adds `dedupe_result { found_existing, match_reason, existing_contact_id }`. Not used.

**Dedupe match order** (both endpoints): `id`, CRM ids, `person_id`, `email` (primary and additional), then first + last name with a matching company.

**Search**: `POST /contacts/search`. JSON body: `q_keywords`, `contact_stage_ids[]`, `contact_label_ids[]`, `sort_by_field` (`contact_last_activity_date`, `contact_email_last_opened_at`, `contact_email_last_clicked_at`, `contact_created_at`, `contact_updated_at`), `sort_ascending`, `page`, `per_page`. Returns full contact records including `emailer_campaign_ids[]` and `contact_campaign_statuses[]`.

**View**: `GET /contacts/{contact_id}`. Returns `contact` with `person_id`, `organization_id`, `email_status`, `email_unsubscribed`, `emailer_campaign_ids`, `last_activity_date`. **UNCONFIRMED** whether it includes `contact_campaign_statuses` (search does).

**Update**: `PATCH /contacts/{contact_id}`. Not needed.

**Sequence state on a contact** (`contact_campaign_statuses[]` items): `id`, `emailer_campaign_id`, `status` (`active`, `failed`, `paused`, `finished`), `added_at`, `added_by_user_id`, `send_email_from_user_id`, `send_email_from_email_account_id`, `send_email_from_email_address`, `current_step_id`, `current_step_position`, `finished_at`, `paused_at`, `inactive_reason`, `failure_reason` (`hard_bounced`, `spam_blocked`, `bounced`, `past_date_failure`).

### 3.6 Sequences

**Search**: `POST /emailer_campaigns/search`. Query params `q_name`, `page`, `per_page`. 0 credits. Paid plans. Returns `emailer_campaigns[]` with `id`, `name`, `active`, `archived`, `num_steps`, `user_id`, `max_emails_per_day`, `created_at`, `last_used_at`, counters (`unique_scheduled`, `unique_delivered`, `unique_bounced`, `unique_opened`, `unique_replied`, `unique_clicked`, `unique_unsubscribed`), rates (`bounce_rate`, `open_rate`, `reply_rate`, `opt_out_rate`) and `sharing_permission`. No step or template bodies.

**Add contacts**: `POST /emailer_campaigns/{sequence_id}/add_contact_ids`. **Master key required** (403 "Forbidden - Master API key required"). 0 credits.

| Parameter | Notes |
|---|---|
| `emailer_campaign_id` | Required. Same value as `sequence_id` |
| `contact_ids[]` | Required unless `label_names[]` is given |
| `send_email_from_email_account_id` | Required. One id, or an array for mailbox rotation. We send one |
| `user_id` | Optional. The member shown as having added the contacts. We send the sender's Apollo user id |
| `sequence_active_in_other_campaigns` | Default `false`. We send `false`. "This parameter does not override your workspace's enrollment criteria." |
| `sequence_finished_in_other_campaigns` | Default `false`. We send `false` |
| `sequence_same_company_in_same_campaign` | Default `false`. We send `false` |
| `sequence_unverified_email`, `sequence_no_email`, `sequence_job_change` | Default `false`. We send `false` |
| `contacts_without_ownership_permission` | Default `false`. Left `false` because we set `owner_id` at contact create |
| `add_if_in_queue`, `contact_verification_skipped` | Default `false`. Left alone |
| `status`, `auto_unpause_at` | Optional `active` / `paused` with a scheduled unpause. Not used |

Response: `contacts[]` (those added, with `contact_campaign_statuses`), `skipped_contact_ids` (object: contact id → reason), `skipped_contact_details` (contact id → `conflicting_sequence_id`, `conflicting_sequence_name`), `emailer_campaign`, `emailer_steps[]`, `emailer_touches[]`.

Skip reasons: `contact_not_found`, `contacts_already_exists_in_current_campaign`, `contacts_active_in_other_campaigns`, `contacts_finished_in_other_campaigns`, `contacts_without_email`, `contacts_unverified_email`, `contacts_with_job_change`, `contacts_in_same_company`, `contacts_without_ownership_permission`, `contacts_in_pending_state`, `contacts_with_unverified_user_managed_email`, and workspace-rule reasons prefixed `enrollment_criteria_` (`..._active_in_other_sequence`, `..._email_not_verified`, `..._user_managed_email`, `..._no_phone_number`, `..._no_linkedin_url`, `..._owner`, `..._stage_excluded`). Unknown reasons are stored verbatim.

422 examples: "Please specify either contact_ids or label_names.", "These mailboxes are no longer active."

**Stop or remove**: `POST /emailer_campaigns/remove_or_stop_contact_ids`. Query params `emailer_campaign_ids[]`, `contact_ids[]`, `mode` (`stop`, `remove`, `mark_as_finished`), all required. Response has `contacts[]`, `contact_statuses` (counts that can read `"loading"`), `num_contacts`. The 403 example is titled "Need master API key".

**Per-contact timeline**: `POST /emailer_campaigns/activity_feed`. JSON body `contact_id` (required), `sequence_id`, `per_page` (max 50, no paging). Returns `events[]` newest first with `type` (`enrolled`, `paused`, `resumed`, `failed`, `completed`, `removed`, `replied`), `occurred_at`, `sequence_id`, `sequence_name`, `step_position`, `emailer_message_id`. This is the only documented source of a real **reply timestamp**.

**Create / update sequence** (`POST /sequences`, `PUT /sequences/{id}`): can write step templates (`emailer_steps` → `emailer_touches` → `emailer_template { subject, body_html }`). The create response echoes template bodies; nothing documented reads the templates of an existing sequence. Not used: members build sequences in the Apollo UI.

### 3.7 Outreach emails

**Search**: `GET /emailer_messages/search`. 0 credits. Scoped key or master. General rate limits. 50,000-record display limit.

| Parameter | Values |
|---|---|
| `emailer_campaign_ids[]`, `not_emailer_campaign_ids[]` | Sequence ids |
| `user_ids[]` | Sender user ids |
| `email_account_id_and_aliases` | Mailbox (format undocumented) |
| `emailer_message_stats[]` | `delivered`, `scheduled`, `drafted`, `not_opened`, `opened`, `clicked`, `unsubscribed`, `demoed`, `bounced`, `spam_blocked`, `failed_other` |
| `emailer_message_reply_classes[]` | `willing_to_meet`, `follow_up_question`, `person_referral`, `out_of_office`, `already_left_company_or_not_right_person`, `not_interested`, `unsubscribe`, `none_of_the_above` |
| `emailer_message_date_range_mode` | `due_at` or `completed_at` |
| `emailer_message_date_range[min]`, `[max]` | `YYYY-MM-DD` |
| `not_sent_reason_cds[]` | `email_unverified`, `ownership_permission`, `gdpr_compliance`, `not_valid_hard_bounce_detected`, `email_on_global_bounce_list`, `no_active_email_account`, and others |
| `q_keywords`, `page`, `per_page` | |

There is no updated-since filter and no sort parameter.

Response: `emailer_messages[]`, `emailer_steps[]` (`id`, `emailer_campaign_id`, `position`, `wait_time`, `wait_mode`), `num_fetch_result`. Message fields we use: `id`, `emailer_campaign_id`, `emailer_step_id`, `campaign_position`, `campaign_name`, `contact_id`, `user_id`, `email_account_id`, `status`, `to_email`, `to_name`, `from_email`, `from_name`, `subject`, `body_text`, `body_html`, `due_at`, `completed_at`, `failed_at`, `failure_reason`, `not_sent_reason`, `bounce`, `spam_blocked`, `replied`, `reply_class`, `created_at`, `provider_thread_id`. Search records carry **no** open or click counts.

**Stats for one message**: `GET /emailer_messages/{id}/activities`. Master key only. Returns `emailer_message` with everything above plus `num_opens`, `num_clicks`, `emailer_message_events[]` (schema undocumented, empty in the example) and a nested `contact` (`email_status`, `email_unsubscribed`, `emailer_campaign_ids`, `last_activity_date`). No per-event timestamps.

**Content of sent emails**: `POST /emailer_messages/get_content`. JSON body `ids` (max 10), `body_format` (`plain` or `html`). Returns `subject`, `body`, `sent_at`, `recipients[]` for emails "your team has already sent". Drafted, scheduled and failed emails are omitted.

### 3.8 Users and mailboxes

**Users**: `GET /users/search`. Params `page`, `per_page`. Returns `users[]` with `id`, `email`, `name`, `first_name`, `last_name`, `team_id`, `deleted`, `should_include_unsubscribe_link`, `enable_open_tracking`, `enable_click_tracking`, and `pagination`.

**Email accounts**: `GET /email_accounts`. No params, no paging. Returns `email_accounts[]` with `id`, `user_id`, `email`, `aliases[]`, `type`, `active`, `default`, `email_daily_threshold`, `max_outbound_emails_per_hour`, `seconds_delay_between_emails`, `revoked_at`, `inactive_reason`, `last_synced_at`.

The `user_id` on each email account gives the member-to-mailbox mapping directly; the admin page only needs to match Apollo users to our users by email and confirm.

### 3.9 Usage

**API usage and rate limits**: `POST /usage_stats/api_usage_stats`. Optional `endpoints[]` (paths without a leading slash, max 74). Response is keyed by endpoint, each with `day`, `hour`, `minute` → `{ limit, consumed, left_over }`. This tells us the real limits for our plan.

**Credit usage**: `POST /usage_stats/credit_usage_stats`. No params. Returns `credit_usage_stats` by credit type (`lead_credit`, `export_credit`, ...) with `limit`, `consumed`, `left_over`, plus `current_credit_cycle { start_date, end_date }`. Used to cross-check our CreditLedger on the dashboard.

**Analytics report**: `POST /reports/sync_report`, 5 calls per hour. Email metrics (`num_emails_sent`, `num_emails_opened`, `num_emails_replied`, `num_emails_bounced`, `num_emails_unsubscribed`) grouped by `emailer_campaign_id`, `smart_user_id` or `smart_datetime_day`. Optional daily cross-check of our own numbers; not on the critical path.

## 4. Sourcing design that follows from the docs

People Search alone cannot tell us which company a person belongs to beyond a name. So each search run does:

1. **Company Search** with the preset's bucket range (`organization_num_employees_ranges[]`), industries, keyword tags and funding filters. 1 credit per 100 companies. Gives org id, domain and founded year. Post-filter on `founded_year`.
2. Drop companies whose domain or org id is already in our DB, suppressed or `doNotContact`.
3. **People Search** per company with `organization_ids[]=<id>` and the bucket's `person_seniorities[]`, `per_page` set to the per-company cap. 0 credits. Search limits (6,000/hour, 50,000/day on paid plans) allow thousands of companies per run.
4. Upsert Company and Prospect (`SOURCED`). The size bucket comes from the query that found the company. Real last name, seniority, LinkedIn URL and employee count arrive with enrichment, and the pre-enroll gate re-checks seniority and size against the rules then.

Cost per 1,000 enrolled prospects at 2 per company: about 5 credits of company search plus 1,000 enrichment credits (more if some come back unverified).

## 5. Sync design that follows from the docs

Per-endpoint daily limits (2,000/day on Basic and Professional) rule out one `/activities` call per message. Every 10 minutes:

1. `emailer_campaigns/search`: 1 to 2 calls.
2. `emailer_messages/search` with `emailer_message_date_range_mode=due_at` over a rolling window (yesterday through the furthest scheduled step), paged. Upserts every message and its status, `replied`, `reply_class`, `bounce`, `spam_blocked`.
3. The same search filtered by `emailer_message_stats[]=opened`, `clicked`, `bounced`, `unsubscribed`, `spam_blocked` over a longer window (30 days) to catch engagement on older emails. An open first seen in this pass gets `openedAt = now`.
4. `contacts/search` sorted by `contact_updated_at` descending, paged until we reach the stored cursor. Each contact's `contact_campaign_statuses[]` updates Enrollment status and current step and is the input to reconciliation (contacts in a sequence we did not enroll, or in more than one).
5. `/activities` only for messages whose engagement changed and only within a per-run budget, to fill `numOpens` / `numClicks`. `activity_feed` only for newly replied prospects, to get the reply time.
6. A nightly full pass over all messages per sequence (windowed by month to stay under 50,000 records) as a safety net.

`reply_class` of `unsubscribe` or `not_interested`, the `unsubscribed` stat, and any bounce feed Suppression automatically.

## 6. Open items to verify with a live key

1. Does People Search return an organization id on each person in practice?
2. Does `contacts/search` accept sorting by `contact_updated_at` together with `page` beyond a few pages, and does a sequence status change bump `updated_at`?
3. Exact `email_status` values from enrichment.
4. Does `GET /contacts/{id}` include `contact_campaign_statuses`?
5. Shape of `emailer_message_events[]`, in case it does carry timestamps.
6. Real per-endpoint limits for our plan (read from `api_usage_stats`).
7. Is `remove_or_stop_contact_ids` synchronous?
8. Which plan tier allows `add_contact_ids` through the API.
