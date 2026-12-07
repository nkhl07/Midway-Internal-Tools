# Outreach Pipeline — Midway Ventures @ VT

The club's single record of Apollo.io cold-email outreach. Members find prospects, claim them, and enroll them into their own Apollo sequences from here; the app records every email Apollo sends (including from sequences set up directly in Apollo) and makes sure **nobody is cold-emailed twice**, by a second sequence or a second member.

- How it is built: [docs/architecture.md](docs/architecture.md)
- What the Apollo API does and does not offer: [docs/apollo-notes.md](docs/apollo-notes.md)

## What is in the box

| Page | What it is for |
|---|---|
| `/source` | Search Apollo by company size and seniority rules, then enrich (reveal business emails) after a credit estimate |
| `/my-queue` | Claim ready prospects, enroll them into one of your sequences, stop a sequence |
| `/pipeline` | Every prospect as a board or a table; drag to move the stages that are set by hand |
| `/prospects/[id]` | One person: stage, every email, history, notes |
| `/emails` | Every outreach email with opens, replies and bounces |
| `/dashboard` | Totals, emails per day, pipeline by stage, per member and per sequence |
| `/admin` | Members and mailboxes, suppression list, company rules, compliance checklist, conflicts, Apollo usage, audit log |

Every table has a CSV export.

Two processes share one Postgres database:

- **web** — the Next.js app. It never talks to Apollo; it queues jobs.
- **worker** — `src/worker.ts`. The only process that calls Apollo and the only one that needs the API key. Run **exactly one**.

## Run it locally

You need Node 22+ and Docker (for Postgres).

```bash
cp .env.example .env
```

```bash
docker compose up -d
```

```bash
npm install
```

```bash
npm run db:migrate
```

```bash
npm run db:seed
```

Then, in two terminals:

```bash
npm run dev
```

```bash
npm run worker:dev
```

Open http://localhost:3000. With the defaults in `.env.example` the app runs in **mock mode**: Apollo is simulated from fixture files, nothing is sent and no credits are spent. The seed adds five sample members and prospects in every stage, and `AUTH_DEV_LOGIN=true` lets you sign in as any of them without Google (this shortcut is ignored in production).

`npm run db:seed -- --reset` wipes the database and seeds again.

### Checks

```bash
npm run typecheck
```

```bash
npm run lint
```

```bash
npm test
```

Tests run against a real Postgres database (`TEST_DATABASE_URL`, created by docker-compose as `midway_test`), including the two-members-at-once races behind the no-double-email guarantee.

## Environment variables

| Variable | Needed by | What it does |
|---|---|---|
| `DATABASE_URL` | web, worker | Postgres connection string |
| `TEST_DATABASE_URL` | tests only | A separate database for `npm test`. Must differ from `DATABASE_URL` |
| `AUTH_SECRET` | web | Session signing secret. Generate with `npx auth secret` |
| `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET` | web | Google OAuth client (see below) |
| `AUTH_URL` | web | Public URL of the app, e.g. `https://outreach.example.org`. Google sends people back here after sign-in. On Render and Railway it defaults to the address the host gives the service; set it when you use a custom domain or another host |
| `SEED_ADMIN_EMAIL` | web | Google account of the first admin. Used only while no active admin exists |
| `AUTH_DEV_LOGIN` | web, local only | `true` = sign in as any member without Google. Ignored when `NODE_ENV=production` |
| `APOLLO_MODE` | web, worker | `mock` (simulated) or `live`. Set it explicitly in production so both processes agree |
| `APOLLO_API_KEY` | **worker only** | Apollo master API key. Never sent to the browser, never logged |
| `DRY_RUN` | web, worker | `true` = searches and sync use the real account, but creating contacts, enrolling and stopping are only logged. Defaults to `true` in development and `false` in production |
| `APOLLO_PLAN` | worker | `free`, `basic`, `professional` or `organization`. Sets the starting rate limits until Apollo reports the real ones |
| `CAP_TIMEZONE` | web, worker | Time zone in which "today" is counted for daily mailbox caps. Default `America/New_York` |
| `LOG_LEVEL` | web, worker | `debug`, `info`, `warn` or `error` |

### The three modes

| `APOLLO_MODE` | `DRY_RUN` | What happens |
|---|---|---|
| `mock` | any | Everything is simulated. For development and demos |
| `live` | `true` | Real searches, enrichment (spends credits) and sync. Nobody is enrolled; enrollments are recorded here only and marked as dry runs |
| `live` | `false` | Real enrollments. Emails go out |

The current mode is shown in a bar at the top of every page.

## The Apollo master API key

Enrolling contacts into a sequence is the one Apollo endpoint that only a **master** key can call, so a normal scoped key is not enough.

1. Sign in to Apollo as a workspace admin.
2. Go to **Settings → Integrations → API Keys** and create a key.
3. Turn on **Set as master key**.
4. Put it in `APOLLO_API_KEY` on the **worker** (locally: in `.env`). Do not add it to the web service, to any `NEXT_PUBLIC_` variable, or to the repository.

The key acts as the workspace's longest-standing admin, not as the member who clicks Enroll. The app passes each member's Apollo user and mailbox on every call so that Apollo attributes contacts and emails to the right person, which is why the mapping below matters.

Some sequence endpoints are limited to paid Apollo plans, and Apollo does not publish which tier. If the worker logs a 403 on sequence calls, the workspace plan is the reason. Items that could only be checked with a live key are listed at the end of [docs/apollo-notes.md](docs/apollo-notes.md).

## Google sign-in

1. In the [Google Cloud console](https://console.cloud.google.com/apis/credentials) create an **OAuth client ID** of type *Web application*.
2. Add the redirect URI `https://YOUR-HOST/api/auth/callback/google` (locally `http://localhost:3000/api/auth/callback/google`).
3. Put the client ID and secret in `AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET`.

Only people listed under **Admin → Members** can sign in, with exactly the Google account shown there. The first admin comes from `SEED_ADMIN_EMAIL`; everyone else is added in the app.

## Mapping members to Apollo mailboxes

Each member sends from their own Apollo mailbox. A member can't claim or enroll until at least one mailbox is mapped to them.

1. Each member connects their mailbox in Apollo as usual (Apollo → Settings → Mailboxes).
2. An admin adds the member under **Admin → Members** with their Google email.
3. Wait for the next sync, or press **Sync now**. The worker reads Apollo's users and mailboxes (hourly, and with every manual sync).
4. If the member's Google email is the same as their Apollo login, their Apollo user and mailboxes are linked automatically. Otherwise pick their Apollo user in the **Apollo user** column; their mailboxes follow at the next sync. A mailbox that still belongs to nobody appears under **Apollo mailboxes not mapped to anyone**, where you can give it to a member.
5. Set each mailbox's **daily cap for new contacts** (default 40). Claims and enrollments count against it; follow-up steps do not.

Emails sent from an unmapped mailbox are still recorded, but nobody can enroll from it.

## Deploying (web + worker + Postgres)

Both processes run from the one [Dockerfile](Dockerfile):

| Process | Command | Notes |
|---|---|---|
| web | `npm run start:prod` (the image default) | Applies migrations, makes sure a first admin exists, serves on `$PORT`. Health check: `GET /api/health` |
| worker | `npm run worker:prod` | Applies migrations, then runs the job worker. **One instance only** |

### Render

[render.yaml](render.yaml) describes all three pieces.

1. Push this repository to GitHub.
2. In Render choose **New → Blueprint** and pick the repository.
3. Render asks for the values marked `sync: false`: `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET`, `SEED_ADMIN_EMAIL` (web) and `APOLLO_API_KEY` (worker). `AUTH_SECRET` is generated and `DATABASE_URL` is wired to the database.
4. After the first deploy, add `https://<web-service>.onrender.com/api/auth/callback/google` to the Google OAuth client and sign in as the first admin.
5. With a custom domain, set `AUTH_URL` on the web service to `https://your-domain` and add `https://your-domain/api/auth/callback/google` to the Google OAuth client.

The Blueprint starts in **live + dry run**. When you are ready to send, set `DRY_RUN` to `false` in the `midway-outreach-shared` environment group; both services pick it up.

Background workers have no free plan on Render, and the plans in the Blueprint are Render's defaults; change them in the dashboard.

### Railway

Railway has no blueprint file for this, so set it up in the dashboard:

1. New project → **Deploy from GitHub repo**. Railway builds the Dockerfile. This is the **web** service; leave its start command empty, set the health check path to `/api/health`, and generate a public domain.
2. Add a **PostgreSQL** database to the project.
3. Add a second service from the same repository for the **worker**, set its start command to `npm run worker:prod`, give it no public domain, and keep it at one replica.
4. Variables: on both services set `DATABASE_URL` to `${{Postgres.DATABASE_URL}}`, plus `APOLLO_MODE`, `DRY_RUN`, `APOLLO_PLAN` and `CAP_TIMEZONE`. On web add `AUTH_SECRET`, `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET` and `SEED_ADMIN_EMAIL`. On the worker add `APOLLO_API_KEY`.

### Anywhere else

Any host that can run a Docker image twice against one Postgres 16 database works. `docker compose --profile app up --build` runs the same image locally.

Do not run `npm run db:seed` against production: it adds the sample members.

## Going live: a short checklist

1. Deploy with `APOLLO_MODE=live` and `DRY_RUN=true`. Sign in, add members, map mailboxes.
2. Press **Sync now**. Existing sequences, contacts and already-sent emails are imported. Anyone already in an Apollo sequence becomes an enrollment here, so they can't be enrolled again. Anything the app would not have allowed (a person in two sequences) shows up under **Admin → Conflicts**.
3. Import your existing clients and do-not-contact list under **Admin → Suppression list** (CSV: one email or domain per row).
4. Check **Admin → Company rules** (size ranges, who may be contacted, people per company).
5. Open every active sequence template in Apollo and tick off **Admin → Compliance**: real sender identity, physical mailing address, working opt-out line (CAN-SPAM). The sync also warns when a sequence's sent emails contain no opt-out wording.
6. Do one dry-run enrollment and read the worker log to see what would have been sent to Apollo.
7. Set `DRY_RUN=false`, enroll a small batch, and confirm in Apollo that each person is in exactly one sequence.

## How nobody gets emailed twice

In short (details and the test list are in [docs/architecture.md](docs/architecture.md)):

1. **Database constraints.** A normalized email, an Apollo person and an Apollo contact can each belong to one prospect only, and a prospect can have one enrollment, ever. The database refuses the second one even if two members click at the same instant.
2. **Atomic claims.** Claiming happens in one transaction; the loser is told who already has the person.
3. **One gate.** Every enrollment path runs the same check: suppression list, existing enrollment, company ownership, people per company, mailbox cap.
4. **Idempotent jobs.** The enrollment row is written before Apollo is called and is never retried into a different sequence.
5. **Apollo's own check.** Contacts are created with Apollo's dedupe on, and enrollment refuses people who are active or finished in other sequences. Anyone Apollo skips is recorded with the reason.
6. **Reconciliation.** Every 10 minutes the worker reads Apollo's emails and contacts. A person enrolled outside the app, or found in more than one sequence, is imported and raised as a conflict for an admin.

Follow-up steps within one sequence are expected and are not treated as duplicates.

## Rules that are always on

- Business emails only: every enrichment call passes `reveal_personal_emails=false`.
- Unsubscribes, bounces and "not interested" replies go on the suppression list automatically, and an opt-out can't be removed from it.
- Enrichment shows a credit estimate first and never enriches the same person twice.
- Every claim, enrollment, stage change, suppression and settings change is written to the audit log.

## Day-to-day operations

- **Sync** runs every 10 minutes, with a full re-read nightly. **Sync now** is in the sidebar. The last run's numbers are under **Admin → Apollo and sync**.
- **Rate limits and credits** as Apollo reports them are on the same page. The worker keeps a token bucket per endpoint and backs off on 429s.
- **Logs** are JSON lines on stdout, one per Apollo call and per job. The API key is redacted.
- **Failed enrollments** are never retried automatically. They are listed under **Admin → Conflicts** and in the member's queue; check Apollo, then release the person so they can be claimed again.
- **Changing the schema**: edit `prisma/schema.prisma`, run `npm run db:migrate`, commit the new migration. Production applies it on the next start.
