# Architecture plan

The plan the app was built from; setup and deployment are in the [README](../README.md). Schema: [prisma/schema.prisma](../prisma/schema.prisma). Apollo facts: [apollo-notes.md](apollo-notes.md).

## Processes

| Process | Does | Talks to Apollo |
|---|---|---|
| `web` (Next.js App Router) | UI, Auth.js Google sign-in, server actions that read and write Postgres and enqueue jobs | Never |
| `worker` (`src/worker.ts`, pg-boss) | Sourcing, enrichment, enrollment, stop, sync, reconciliation, usage polling | Always, through one client |
| Postgres | App tables plus the pg-boss schema | |

Only the worker calls Apollo. That keeps the master key in one process and makes one in-process rate limiter the single authority, so run **exactly one worker instance**. Actions that need an Apollo answer (search preview count, "pull Apollo users", "Sync now") enqueue a job and the page polls its result.

## Layout

```
src/
  app/                      routes: pipeline, prospects/[id], emails, source, my-queue, dashboard, admin
  server/
    apollo/
      client.ts             ApolloClient interface (one method per endpoint in apollo-notes.md)
      http-client.ts        real client: x-api-key, Zod parsing, logging, rate limiter, 429 backoff
      mock-client.ts        fixture-backed client used in dev, tests and when no key is set
      dry-run-client.ts     wraps the real client; logs instead of calling bulk_create / add_contact_ids / remove_or_stop
      schemas.ts            Zod schemas, all .passthrough(); unknown keys are logged once per endpoint
      rate-limiter.ts       token bucket per endpoint, corrected from x-*-requests-left headers
    dedup/
      normalize.ts          email and domain normalization
      claim.ts              atomic claim
      gate.ts               the one pre-enroll gate
      enroll.ts             PENDING row -> Apollo -> ACTIVE / FAILED
      reconcile.ts          conflict detection
    jobs/                   one file per pg-boss job
    stage.ts                the only function that changes Prospect.stage (writes ProspectStageEvent + AuditEvent)
    audit.ts, settings.ts, auth.ts
  worker.ts
prisma/schema.prisma, prisma/seed.ts
tests/                      Vitest against Postgres from docker-compose
```

## Auth

Auth.js with Google, JWT sessions, no adapter tables. The `User` table is the allowlist: `signIn` rejects any Google account whose email has no active `User` row. Role is read from the DB on each request so a deactivation takes effect immediately. The first admin comes from `SEED_ADMIN_EMAIL`.

## The no-double-email layers

1. **Constraints**: unique `Prospect.emailNormalized`, `Prospect.apolloPersonId`, `Prospect.apolloContactId`, `Enrollment.prospectId`. If enrichment returns an email another prospect already holds, the insert fails on the constraint and the newcomer is parked as `DO_NOT_CONTACT` with `duplicateOfId` set and no email stored.
2. **Atomic claim**: one transaction. Lock the sender's Mailbox row (`FOR UPDATE`) and count today's enrollments plus current claims against the cap. Select READY, unowned prospects `FOR UPDATE SKIP LOCKED`, lock their Company rows, apply company ownership and the per-company limit, then `UPDATE ... WHERE ownerUserId IS NULL AND stage = 'READY' RETURNING`. Single-prospect claims use the same UPDATE and report "already claimed by X" when it returns nothing.
3. **Gate** (`gate.ts`): pure checks run inside the enrolling transaction against locked rows. Rejects on suppressed email or domain, existing Enrollment, any EmailMessage to that address, company `doNotContact` / other owner / over the active limit, seniority or size outside the bucket rules, email not verified (setting), mailbox over cap. Called by claim, by the enroll job, and by nothing else: there is no other path to Apollo's enroll call.
4. **Idempotent enroll**: the job inserts the Enrollment as PENDING with `ON CONFLICT (prospectId) DO NOTHING` and only proceeds for rows it inserted. A crash leaves PENDING rows; recovery asks Apollo for the contact's sequence status first and marks ACTIVE or FAILED from that. FAILED is terminal until an admin releases it by hand (audited).
5. **Apollo-side backup**: `contacts/bulk_create` with `run_dedupe=true` and `owner_id`; `add_contact_ids` with every "allow anyway" flag `false`. Every `skipped_contact_ids` entry is stored on the Enrollment as `error`.
6. **Reconciliation**: the sync imports every message and every contact's `contact_campaign_statuses`. A recipient in a sequence we did not enroll is imported (Prospect + Enrollment with `APOLLO_UI_IMPORT`) and filed as `ENROLLED_OUTSIDE_APP`. A recipient with a second enrollment or a second sender is filed as `DUPLICATE_RECIPIENT`. `Enrollment.prospectId` stays strictly unique, so the second enrollment lives in the Conflict's details and its emails are still stored in EmailMessage with `sequenceId` set.

## Places I chose differently from the brief

| Brief | Plan | Why |
|---|---|---|
| Source by paging People Search | Company Search first, then People Search per company | People Search returns no org id, domain or headcount (notes section 4) |
| One enroll job per prospect, keyed by prospectId | One job per Enroll click, keyed by batch; idempotency per prospect comes from the unique Enrollment row | `bulk_create` takes 100 contacts and `add_contact_ids` takes many ids, so a batch of 40 costs 2 calls instead of 80. The "exactly one Apollo call" test still holds |
| Sync calls `/activities` for engagement | Stat-filtered message search, with `/activities` under a budget | Per-endpoint limit of 2,000 calls/day on Basic and Professional |
| `openedAt` / `clickedAt` from Apollo | Time first seen by our sync | Apollo documents no such timestamps |
| Template opt-out check | Check `body_text` of sent emails per sequence, and show each member's `should_include_unsubscribe_link` setting | No API to read template bodies |
| `Company.apolloOrgId`, `domain`, `Prospect.apolloPersonId` required | Nullable, still unique | Contacts imported from the Apollo UI may lack them; an import must never fail |

## Jobs

| Job | Trigger | Singleton key |
|---|---|---|
| `source.run` | User starts a SearchRun | run id |
| `source.preview` | Preset preview | preset id |
| `enrich.batch` | User confirms the credit estimate | batch id; prospects are marked `enrichRequestedAt` in the enqueueing transaction so none is enriched twice |
| `enroll.batch` | Enroll click | batch id |
| `enroll.stop` | Stop action | prospect id |
| `sync.all` | Every 10 min and "Sync now" | `sync` (never two at once) |
| `sync.full` | Nightly | `sync-full` |
| `apollo.directory` | Admin "pull users and mailboxes" | `directory` |
| `apollo.usage` | Hourly | `usage` |

## Modes

- `APOLLO_MODE=mock | live` (default `mock` when `APOLLO_API_KEY` is unset).
- `DRY_RUN=true` (default in development): live reads, but contact creation, enrollment and stop are logged and answered with synthetic success so the rest of the flow runs.
- Every Apollo call logs endpoint, status, duration, credits and remaining quota as JSON. The key is redacted at the logger.

## Tests first (step 3)

Against real Postgres with the mock client: concurrent claim of one prospect (one winner); two enroll jobs for one prospect (one Apollo call); same email under two person ids; suppressed domain blocks; reconciliation flags a planted duplicate; plus mailbox cap under concurrent claims and company-owner race.
