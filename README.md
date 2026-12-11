# VMPix V3 Data API

Unified backend-only data API for the VMPix V3 archive workbook.

## First setup

```bash
npm install
npm start
```

Local health check:

```txt
http://localhost:3000/health
```

## Environment variables

Copy `.env.example` values into Render environment variables.

Required:

- `DATABASE_URL`
- `GOOGLE_SHEET_ID`
- `ADMIN_TOKEN`
- tab GIDs such as `GID_MUSIC_BANDS`, `GID_MUSIC_SHOWS`, `GID_WRESTLING_MATCHES`, etc.

Optional but recommended:

- `CORS_ALLOW_ORIGINS`
- `SMUG_API_KEY`
- `SMUG_NICKNAME`
- `IMPORT_LOCK_TTL_MS`
- `IMPORT_STALE_WARNING_HOURS`

Do not log or commit real token/API key values.

## Current routes

```txt
/api/music/bands
/api/music/shows
/api/music/people
/api/music/people/db/:personId
/api/music/venues
/api/wrestling/shows
/api/wrestling/people
/api/wrestling/venues
/api/stats
```

Add `?refresh=1` to bypass the short memory cache.

On Render, admin/control routes and public routes with `?refresh=1` require an admin token. Pass it with one of:

```txt
x-admin-token: YOUR_ADMIN_TOKEN
Authorization: Bearer YOUR_ADMIN_TOKEN
?admin_token=YOUR_ADMIN_TOKEN
```

## Production checks

Public health:

```txt
/health
/health/db
/health/tables
```

Admin status and diagnostics:

```txt
/api/admin/status
/api/admin/status/imports
/api/admin/diagnostics
/api/admin/diagnostics/imports
/api/admin/diagnostics/relationships
```

Manual import refresh examples:

```txt
/admin/import/music/bands?refresh=1
/admin/import/wrestling/shows?refresh=1
```

Deployment checklist:

- Confirm `/health` returns `ok: true`.
- Confirm `/api/admin/status` rejects missing/invalid tokens.
- Confirm `/api/admin/status` works with `ADMIN_TOKEN`.
- Confirm `/api/music/bands?refresh=1` rejects missing token.
- Confirm import history updates after a manual import.
- Confirm startup logs do not contain secret values.

## Notes

This repo is backend-only. Public data routes are read-only. Admin/import/stats rebuild/control routes are protected by `ADMIN_TOKEN` in Render/production.

## Calendar / Todoist (CAL-03 through CAL-08, disabled by default)

Calendar uses the verified **Voodoo Gigs** project `6gRQ3CfW6Ww7V2fF`. No frontend,
Google Sheets route, existing Admin authentication, or Music/Wrestling import is changed.
`GET /api/calendar` reads PostgreSQL only; visitors never trigger Todoist requests,
schema creation, OAuth refresh, or ingestion. There is no public `refresh=1` bypass.

### Independent integration and public visibility controls (CAL-08)

Both flags default off. `TODOIST_CALENDAR_ENABLED=1` explicitly enables the existing
integration; other values leave it off. `TODOIST_CALENDAR_PUBLIC_ENABLED=true` (or `1`)
explicitly permits public reads; missing, `false`, `0`, and all other values leave them off.
Enabling backend integration is **not authorization to expose Calendar events publicly**.

| Master integration | Public visibility | Behavior |
| --- | --- | --- |
| Off | Off | Integration off; public unavailable |
| Off | On | Integration off; public unavailable |
| On | Off | Configured OAuth, refresh and protected diagnostics work privately; public unavailable |
| On | On | Existing public API behavior, subject to configuration, authorization and freshness |

With exposure disabled, every request reaching `GET /api/calendar` returns
503 / `unavailable`, `events: []`, `freshness: null`, and `Cache-Control: no-store`.
The gate runs before database acquisition. Conditional cache validators, query parameters
and Admin credentials do not bypass it. No snapshot contents or diagnostics are returned,
and public requests never initiate Todoist calls.

The public flag is separate from the credential fingerprint, scheduler, publication
transaction and snapshot freshness. Changing it does not invalidate authorization, reset
the persisted refresh deadline, bypass provider backoff or modify the stored snapshot.
The existing worker resumes against that persisted schedule after a process restart.

Flags are read when the Calendar service is created, not hot-reloaded from environment
changes. Apply an approved configuration deployment/restart to **all** running instances
and verify their effective settings. On Render, use the workflow that applies saved
environment changes; do not assume restarting an older deployment picks them up.
Previously issued successful responses can remain in client/proxy caches for their
remaining lifetime (at most 30 seconds). Disabling visibility cannot revoke bytes already
delivered; origin responses after the new configuration takes effect are always no-store.

### Private validation and public-disable rollback

After separately approved schema, secrets and deployment setup, keep
`TODOIST_CALENDAR_PUBLIC_ENABLED=false` while enabling the master and performing explicitly
authorized OAuth setup. Use the existing authenticated `/api/admin/calendar/status` for
configuration, authorization, refresh status, count and freshness checks. It exposes
`integration_enabled` and `public_enabled` as configured booleans; `configured` and
`authorized` separately describe readiness. A public flag alone does not imply availability.
There is no public preview endpoint or new privileged access mechanism.

Allow the existing bounded worker to perform the approved initial scan, privately validate
only normalized snapshot fields through separately authorized database inspection, then
observe at least two coordinated refresh cycles. Confirm the public endpoint stays
503/unavailable/no-store throughout. Never inspect credentials or raw private tasks.
Only a separate public-exposure approval permits setting the public flag to `true` and
deploying that configuration; then verify the eight-field contract and cache limits.

To withdraw public visibility, set only `TODOIST_CALENDAR_PUBLIC_ENABLED=false`, apply it
to every instance and verify 503/unavailable/no-store, including conditional requests.
OAuth and synchronization may continue privately. If integration must also stop, separately
disable the master flag. Retain the encryption key, credentials and snapshot; do not drop
tables. A code rollback to a version before CAL-08 lacks this gate: disable the master too
before such a rollback. Review startup migrations and environment settings for any deploy.

### Publication contract

An event must have the exact `public-confirmed` or `public-interested` label, a
nonempty title, a valid structured scheduled date, and belong to that project.
`public-confirmed` publishes status `confirmed`; `public-interested` publishes
`interested`. Confirmed takes precedence when both labels exist. Without either
label the task stays private. It must be incomplete,
not deleted, top-level, and non-recurring. `cancelled`, `draft`, or `tentative`
labels override approval. Invalid/ineligible tasks are omitted. Conflicting copies
of the same task during pagination reject the whole scan; identical copies are deduplicated.
Status changes retain the Todoist task ID as `event_id`; each successful scan replaces
the existing snapshot, so changing labels does not duplicate events and removing both
public labels withdraws the event. Status uses the existing JSONB event field; no schema
migration is required. CAL-H2 uses publication policy `voodoo-gigs-public-status-v2`:
previous-policy snapshots remain unavailable until the next successful scheduled refresh.
This does not change the OAuth configuration fingerprint or require reauthorization.

Optional description fields are single lines, with these exact prefixes:

```text
Location: Venue Name — City, State
Public: Optional visitor-facing description.
```

Only those lines are extracted. Repeated/oversized fields are omitted. Other lines,
comments, attachments, assignees, and raw tasks are never stored or returned.
Returned titles/descriptions are **plain text**; clients must use text rendering,
not HTML insertion. Limits: title 500, location 300, public description 2000 characters.

Events contain only `event_id`, `title`, `date`, `start_time`, `all_day`, `location`,
`status` (`confirmed` or `interested`), and `description`. IDs remain opaque strings. The envelope
declares `America/New_York`. Date-only values retain their calendar date. Fixed
instants convert to New York; floating times are interpreted there. Nonexistent or
ambiguous floating DST times are withheld; use an explicitly fixed time instead.
Timed events are excluded at their start; all-day events remain through their local
day. Ordering is date ascending, all-day first, timed instant, then stable ID.

### Credentials and provisioning (separate approval required)

No live credentials, schema changes, or Todoist authorization were applied by CAL-03.
Required configuration: existing `DATABASE_URL`, `TODOIST_CALENDAR_ENABLED=1`,
`TODOIST_CLIENT_ID`, `TODOIST_CLIENT_SECRET`, `TODOIST_TOKEN_ENCRYPTION_KEY` (canonical
base64 for 32 random bytes), and `TODOIST_REDIRECT_URI`. Keep secrets in the deployment
secret store, never Git, query URLs, logs, or frontend configuration. Do not use an
Admin token or a personal Todoist token as the Todoist access token.

The redirect must exactly match the registered URL and end with
`/api/calendar/oauth/callback`, with no query, fragment, or embedded credentials.
HTTPS is required except loopback HTTP outside production/Render. Configuration
changes to credential configuration invalidate stored authorization; reauthorize after changing the client,
secret, redirect, or encryption key. Preserve the encryption key across restarts.
Changing only `TODOIST_CALENDAR_PUBLIC_ENABLED` does not require reauthorization.

After separately approving deployment/schema setup:

1. Register an OAuth application for **`data:read` only**. No write scopes are accepted.
2. Make an authenticated `POST /api/admin/calendar/oauth/start` (no request body).
   It uses existing V3 Admin Bearer authorization and its existing Origin /
   `X-V3-Admin-Request` conventions, or a valid legacy credential in a header.
   New Calendar setup/diagnostics reject query-token-only access and development bypass.
3. Open the returned `authorization_url` and explicitly authorize Todoist. The callback
   consumes a 10-minute, single-use hashed state and encrypted PKCE verifier, exchanges
   the code, and durably stores AES-256-GCM-encrypted access/refresh tokens. No token is
   returned. Authorization alone is not proof of publication or project accessibility.
4. The next coordinated refresh validates project access and writes eligible tasks to
   the PostgreSQL snapshot. Keep public visibility disabled during this private validation.

Token refresh is serialized with a separate PostgreSQL advisory lock. Replacement
refresh tokens are saved atomically. A durable in-progress marker makes an interrupted
or ambiguous token rotation require reauthorization rather than replaying a potentially
consumed token. Persistent 401/403, invalid scope, corrupt ciphertext, and lost rotations
stop external attempts until reauthorization. A known 429 observes the supplied delay.
Do not change existing Admin login/session settings to enable Calendar.

### Refresh, snapshots, and failure behavior

One completion-driven timer per process targets five minutes. A dedicated database
advisory lock plus persisted `next_attempt_at` coordinates multiple instances. Lock or
database failures stop publication. No external worker, cron service, or new dependency
is introduced. Request limit: 10 seconds; whole scan: 60 seconds; page size 50; maximum
20 pages; maximum page response 2 MiB. Cursors are opaque, project filters remain fixed,
loops/partial scans fail, and error bodies are not exposed. Rate-limit delays are
persisted, with at least five minutes between failed scans.

Only complete successful retrieval can atomically replace the normalized snapshot.
A valid empty scan withdraws all previous events; losing approval removes an event on
the next successful reconciliation. Failed attempts update operational status only,
never the verification timestamp or published events. Todoist pagination itself is
not a transaction; publication reflects a bounded scan, not instant synchronization.

Snapshots expire no later than five minutes after scan start. Expiry is shortened to
the first included event's start or all-day boundary, so events cannot become overdue
while cached (including fixed instants in the repeated DST hour). A refresh is scheduled
at that boundary, with a 10-second minimum scheduling gap. A brief unavailable state is
possible while a boundary refresh is running. Polling cannot offer immediate withdrawal.

Public response states:

| HTTP | status | events |
| --- | --- | --- |
| 200 | `ready` | Validated public events |
| 200 | `empty` | `[]`, from a fresh successful snapshot |
| 503 | `stale` | `[]`, expired snapshot |
| 503 | `unavailable` | `[]`, integration/public visibility disabled, misconfigured, unauthorized, missing/invalid snapshot or DB failure |

The envelope includes `timezone`, `events`, and `freshness` (`verified_at`, `expires_at`,
`age_seconds`, or null). Public caching is capped at 30 seconds and remaining freshness;
there is no stale-while-revalidate allowance. Errors are no-store. Clients show loading
while awaiting the request and must not treat an error as an empty calendar.

`GET /api/admin/calendar/status` is protected and no-store. It reports the integration
and public-visibility flags, configuration,
authorization availability, last success, snapshot age/count, refresh status, and a
sanitized error code. The additive `published_status_counts` field contains
`{ confirmed, interested }` counts for a structurally validated stored snapshot matching
the current policy and credential version, or `null` when unavailable. A valid empty
snapshot reports both as zero. These are stored counts, including when stale or blocked;
read them alongside last success, snapshot age and authorization, never as proof of live
publication. It does not query Todoist or expose task/token payloads. Operational
logs contain status/error codes only. The global error serializer is not used here.

This checkout does not establish deployment uptime, instance count, or sleeping policy.
Sleeping services cannot guarantee five-minute refreshes. On wake/restart the database
lock and persisted schedule apply; stale snapshots remain unavailable until a successful
refresh. Do not promise uninterrupted availability without verifying hosting behavior.

### Local verification and deployment safety

`node scripts/test-calendar.js` uses synthetic credentials and injected fetch/database
fixtures. It does not start the server, load `.env`, contact Todoist, or connect to a real
database. It covers API handlers, the independent public gate and conditional requests,
publication, OAuth, locking and scheduling failures. Public-response fixtures explicitly
opt in to visibility; private/default-off fixtures do not. Isolated PostgreSQL tests must
also explicitly select public visibility when verifying ready/empty/stale responses.

**`npm start` / `npm run dev` apply schema and runtime migrations.** Do not use them for
local verification with a production `DATABASE_URL`. Additive table definitions require
a separately authorized migration/deployment. Calendar modules themselves never create
tables. The public endpoint works safely as 503 while the integration remains disabled.

## CAL-04 production-readiness review (2026-10-29)

**Recommendation: NO-GO for production activation.** CAL-03 runtime and publication
policy remain unchanged. This pass adds readiness tests and this checklist only.
The inspected checkout baseline was `a6ee74c9fd9961a48d7a0fe2ed0101d66da95956`.
No live OAuth, production schema application, deployment, secret provisioning or
enablement was performed. The production enablement value itself could not be read.

### Verified findings and blockers

- The original 22 Calendar groups pass; five additional readiness groups pass.
  Two new release checks fail: **27/29** total. The failing checks remain enabled.
  1. `requestJson()` reads a top-level `retry_after`, but not Todoist's documented
     `error_extra.retry_after`. A synthetic body-only 900-second backoff results in
     a 300-second retry. Before activation, accept valid nested backoff metadata
     without shortening a valid server delay, and keep invalid values bounded.
  2. Public/diagnostic snapshot reads use `pool.query()`. Its `query_timeout` does
     not cover waiting for an available pool connection. The installed `pg` Pool,
     with a synthetic transport and its only connection held, leaves the Calendar
     read pending beyond 3300ms despite the 3000ms query timeout. Before activation,
     bound Calendar read connection acquisition and clean up late arrivals; return
     sanitized 503/no-store on failure. Do not alter unrelated database consumers.
- OAuth scope, one-use state, PKCE challenge/verifier consistency, denied callbacks,
  encrypted token persistence, rotation serialization and fail-closed interrupted
  rotation are verified with mocks. Legacy token responses and grace-window responses
  without a recoverable replacement refresh token are rejected safely.
- The current official API documents the exact project filter, `results`/`next_cursor`,
  task fields and structured due dates used here. A new OAuth app defaults to rotating
  refresh tokens; a legacy app must explicitly enable that mode. CAL-03 intentionally
  does not support long-lived personal/legacy tokens. Actual provider enforcement of
  PKCE for the configured confidential app still requires an authorized live test.
- Publication excludes unapproved/ineligible tasks; only the eight public fields are
  returned. Tests cover New York DST, all-day boundaries, partial scans, withdrawals,
  valid empty snapshots, credential changes mid-scan and failed token persistence.
- Isolated Express HTTP checks verify ready/empty/stale/unavailable, no-store errors,
  no ingestion from public reads, and no stale 304 response after snapshot expiry.
  Synthetic restart tests preserve the existing snapshot, credentials and retry delay.
- Import Reporting: **22/22**. Wrestling photo-total: **14/16**, with the same two
  missing-`res.locals` fixture failures reproduced against pre-Calendar `3f6620b`.
  No unrelated test repairs were made. JavaScript syntax and scoped diff checks pass.

### PostgreSQL assessment

The two additive tables use singleton primary keys, UUID credential versions,
TIMESTAMPTZ freshness, a JSONB array check, and status/scope/state constraints.
The primary-key indexes are sufficient for their single-row equality lookups; no
additional event, JSONB or ciphertext index is needed. Snapshot replacement uses
BEGIN/UPDATE/COMMIT and ROLLBACK on failure. The credential row is locked FOR SHARE
during publication to prevent publishing under replaced authorization. A valid
empty array is supported. No Music/Wrestling tables or relationships are changed.

Refresh and OAuth coordination use separate session advisory locks on dedicated
connections, plus persisted scheduling and token-rotation markers. Use a **direct
PostgreSQL connection**, not transaction-pooled PgBouncer, for these session locks.
The worker can hold two connections concurrently; retain capacity for public APIs.
On a lost connection PostgreSQL releases session locks and rolls back uncommitted
transactions; a restarted worker consults the persisted schedule before another scan.
An ambiguous committed token exchange deliberately requires reauthorization.

Real schema execution, grants, locking, transaction rollback and connection-loss
recovery remain **unverified**: no disposable PostgreSQL/Docker runtime or explicitly
identified test database was available. Mock SQL tests and the installed-driver probe
are not a substitute. Before migration, check whether either table already exists
and compare its definition; CREATE TABLE IF NOT EXISTS does not validate an existing
table. The existing `db.js` sets `rejectUnauthorized: false`; certificate/network
assurance must be reviewed for the intended production connection separately. This
pre-existing shared setting was inspected but not changed.

### Hosting and live access

Render connector operations were unavailable; the browser reached Render sign-in.
No Render CLI, local Render Blueprint, or configured non-production Todoist credentials
were available in the scoped checks. Service identity, plan, region, instance count,
deployed commit, environment configuration and database state could not be verified.
No account sign-in or authorization was initiated.

Render Free web services sleep after 15 minutes without inbound traffic; an in-process
timer cannot guarantee five-minute refreshes while asleep. Verify a continuously
running service before activation; if the target is Free, an approved paid-compute
change is needed for this design. No cron or additional service is proposed here.
Multiple running instances use the existing database locks/persisted schedule; this
behavior is mock-tested, not yet exercised on Render. Restarts preserve PostgreSQL
snapshots and encrypted tokens; expired snapshots remain withheld until refresh succeeds.

Even on continuous hosting, the current schedule starts the next scan at the freshness
boundary, so a brief 503/stale window can occur during a successful refresh. Rate limits
or downtime can extend unavailability, and removal of approval is bounded by polling,
not instantaneous. Keep the existing health endpoint: Calendar's intentionally disabled
or stale 503 response must not become the whole service's health check.

### Controlled activation checklist — not executed

Every production write, configuration change, authorization or deploy below requires
separate user approval. CAL-05A/B and CAL-06A/B/C address the earlier failing checks and
isolated PostgreSQL verification; they do not establish live Render/Todoist readiness.
Do not create live test tasks.

1. **Migration approval:** verify the target service/database and pending migrations.
   Apply only the two additive CAL-03 definitions under a reviewed transaction with
   bounded lock/statement timeouts; inspect resulting columns, constraints and indexes.
   Existing startup applies the full schema and runtime migrations even when Calendar
   is disabled, so a backend deployment must not be treated as a migration-free step.
2. **Render configuration approval:** verify a continuously running service, correct
   Node runtime (18+), direct PostgreSQL URL, adequate connection capacity, intended
   workspace/region and existing Admin/CORS settings. Keep `TODOIST_CALENDAR_ENABLED=0`
   and `TODOIST_CALENDAR_PUBLIC_ENABLED=false` throughout preparation. No new service or
   scheduler is required by this plan.
3. **Encryption-key approval:** provision `TODOIST_TOKEN_ENCRYPTION_KEY` as canonical
   base64 for 32 cryptographically random bytes in Render secrets. Preserve it securely
   across restarts/rollbacks; do not rotate it casually or print it. Configuration/key
   changes invalidate existing authorization and require a reviewed reauthorization.
4. **OAuth application approval:** configure a confidential Todoist OAuth application
   with refresh tokens enabled, `data:read` only, and an exact HTTPS redirect ending in
   `/api/calendar/oauth/callback`. Provision `TODOIST_CLIENT_ID`, `TODOIST_CLIENT_SECRET`
   and `TODOIST_REDIRECT_URI`. Preserve the existing `DATABASE_URL` and Admin credentials.
5. **Private integration and account authorization approval:** enable only
   `TODOIST_CALENDAR_ENABLED=1`, keeping `TODOIST_CALENDAR_PUBLIC_ENABLED=false`.
   Complete the protected OAuth start and explicit account consent. CAL-08 separates
   public exposure from integration: the worker can write the validated snapshot while
   public reads remain unavailable. This is private validation, not a database dry run.
6. **Initial real scan:** allow the existing bounded worker to retrieve only project
   `6gRQ3CfW6Ww7V2fF`; verify approval/exclusion behavior against existing approved tasks.
   Confirm no personal tasks, raw descriptions or extra fields reach storage/output.
7. **Publication verification:** read back only normalized snapshot fields and freshness;
   confirm credential linkage and success, including legitimate empty publication. Never
   print ciphertext, raw OAuth responses or private task fields during inspection.
8. **Refresh monitoring:** use authenticated `/api/admin/calendar/status` and sanitized
   status logs across at least two refresh cycles. Check expiry/cache behavior, retries,
   restart recovery and absence of overlapping workers. Inspect query-string logging
   so OAuth callback codes/state are not retained in proxy/access logs.
9. **Public exposure approval and verification:** only after private validation, set
   `TODOIST_CALENDAR_PUBLIC_ENABLED=true` and deploy the approved configuration to all
   instances. Check the approved production URL for ready or verified
   empty, exact eight-field records, New York dates and bounded cache headers. Exercise
   stale/unavailable and failure injection in staging, not by disrupting production.
   No frontend Calendar changes are part of this activation.
10. **Rollback approval:** set `TODOIST_CALENDAR_PUBLIC_ENABLED=false` and deploy that
    configuration; verify `/api/calendar` returns 503/unavailable/no-store. Disable
    `TODOIST_CALENDAR_ENABLED` as well if synchronization must stop or code is rolled back
    to a version without the public gate. Allow the
    existing public-cache window (at most 30 seconds) to expire. Retain both additive
    tables, snapshot and encrypted credentials; do not drop tables or alter archive data.
    If code rollback is also needed, verify configuration and schema compatibility first:
    a code rollback does not undo migrations or necessarily apply newly saved environment
    values. Token revocation/key rotation are separate approved actions if required.

Current primary references: [Todoist API v1](https://developer.todoist.com/api/v1/),
[Render Free services](https://render.com/docs/free),
[Render deployments](https://render.com/docs/deploys),
[Render health checks](https://render.com/docs/health-checks),
[Render private networking](https://render.com/docs/private-network),
[Render rollbacks](https://render.com/docs/rollbacks).


## Contact delivery foundation (CON-04B: native Turnstile, inactive)

`POST /api/contact` keeps the approved validation, CORS, request limits, duplicate
guards and safe responses. Formspree now owns Turnstile verification: V3 forwards
the unverified token with the validated message in one POST. Delivery uses the standard Formspree
submission endpoint `https://formspree.io/f/<form-id>`, not the paid submissions
management API. There are no new dependencies, database operations/migrations,
message files, background sends or frontend changes. No live Formspree submission,
email, account creation, provider setting change or production action was performed.

### Configuration (server only)

| Variable | Requirement |
| --- | --- |
| `CONTACT_ENABLED` | Defaults off; only exact `1` enables processing when all prerequisites validate. Keep `0` in this pass. |
| `CONTACT_ALLOWED_ORIGINS` | Explicit comma-separated subset of the code allowlist, currently only `https://vmpix-v3.onrender.com`. No wildcard or shared CORS fallback. |
| `CONTACT_FORMSPREE_FORM_ID` | Dashboard form ID only, 8-32 ASCII letters/digits. No URL, slash, query, fragment, whitespace or encoding. Host and `/f/` path are fixed in code. |
| `CONTACT_FORMSPREE_PROXY_APPROVED` | Defaults `0`. Exact `1` attests that the recipient is verified, native Turnstile rejects invalid challenges, Formspree Restrict to Domain is disabled for this proxy, and single-process/replay safeguards are approved. It cannot inspect provider settings automatically. Keep `0` until these protections are established. |
| `CONTACT_IDEMPOTENCY_SECRET` | Retained configuration name: stable base64 encoding of exactly 32 random bytes. Used for private local key/content/token fingerprints, not a Formspree idempotency guarantee. |

The **public Turnstile site key** belongs in the later frontend widget configuration.
Its **matching secret belongs only in Formspree's CAPTCHA settings**, with CAPTCHA
enabled and Cloudflare Turnstile selected. Neither key is provisioned in this pass.
`TURNSTILE_SECRET_KEY` is no longer read or required by V3 Contact; an old value
has no effect. Removing any production value requires separate approval.

`RESEND_API_KEY`, `CONTACT_FROM_EMAIL`, `CONTACT_TO_EMAIL` and
`CONTACT_SENDER_VERIFIED` are retired from Contact. The recipient and notification
sender are controlled by the approved Formspree form, never by browser input.
Confirm the Voodoo Media/Gmail inbox in Formspree and its required verification.
No Formspree management API key is required or accepted by this adapter.
Configuration is read at factory creation; inactive/incomplete delivery returns
503 to an allowed origin. Unknown/missing origins receive 403. Other APIs and
shared TLS/database settings are unchanged.

### Request and field mapping

- JSON with exactly `name`, `email`, `subject`, `message`, `turnstileToken`.
  Limits remain 100, 254, 150, 5000, 2048 UTF-16 code units respectively.
- Required input is trimmed, message line endings become LF, and invalid Unicode,
  control/header injection, malformed email, extra fields and excessive lengths
  are rejected rather than clipped. No HTML, attachments, destination override,
  `_cc`, extra provider CAPTCHA fields or user-defined headers are accepted.
  `turnstileToken` must be 1-2048 printable non-whitespace ASCII characters;
  missing/malformed values fail locally without contacting Formspree. This is
  structural validation only, not proof that a challenge is authentic or fresh.
- `Content-Type: application/json` (optional UTF-8 charset), exact approved
  `Origin`, and `Idempotency-Key: <13-digit Unix milliseconds>.<lowercase UUID v4>`
  remain required. No query strings, cookies or Admin credentials are needed.
- Formspree receives sanitized `name`, `email`, `subject` (prefixed with
  `[V3 Contact]`) and `message`, plus the unchanged unverified token mapped to
  `cf-turnstile-response`. Its `email` field supplies
  Reply-To and `subject` supplies the notification subject. See
  [Formspree special fields](https://help.formspree.io/articles/building-your-form/special-fields).
  No HTML email is constructed here; Formspree owns notification rendering, so
  review its template/plain-text behavior and escaping before activation.
- Outbound requests use JSON and `Accept: application/json`. They have no API key,
  Authorization, Idempotency-Key, visitor IP, Turnstile secret, Origin or Referer.
  Redirects are refused. Incoming headers are never copied to Formspree.

### Native CAPTCHA ownership and domain configuration

V3 makes **no Siteverify call** and never consumes the challenge before forwarding.
Formspree is the sole verifier. Its documented native integration accepts
`cf-turnstile-response` and uses the configured secret to check the challenge.
See [Formspree Turnstile](https://help.formspree.io/articles/form-and-project-settings/protecting-your-forms-with-cloudflare-turnstile).
Configure the Cloudflare widget for the approved frontend hostname
`vmpix-v3.onrender.com`; retain Cloudflare hostname restrictions. Expiry, authenticity
and single-use validation belong to Formspree/Cloudflare. V3 no longer independently
checks challenge timestamp, returned hostname or `action=contact`; no undocumented
Formspree action enforcement is assumed.

Formspree **must reject missing, invalid, expired and reused challenges** without
accepting a submission. Prove that separately against the configured form before
setting the approval flag; mocks cannot certify external settings. Do not disable
native CAPTCHA or fall back to unprotected delivery on failure. Direct access to
the public Formspree endpoint bypasses V3's origin/field/rate checks, so native
CAPTCHA and provider abuse limits remain essential. A form ID is not authentication.

Formspree's Restrict to Domain feature checks Referer; missing/mismatched values
can send submissions to its spam folder. A server fetch has no natural browser
Referer. **Keep Formspree Restrict to Domain disabled for this backend proxy.**
Do not fabricate a Referer or forward a visitor-supplied one. This setting is
separate from Cloudflare's widget hostname restrictions, which remain enabled.
See [domain restrictions](https://help.formspree.io/articles/form-and-project-settings/restrict-to-domain).
V3's exact origin checks and rate limits remain unchanged; origin checks are a
browser boundary, not authentication for arbitrary HTTP clients. Actual form
settings and invalid-challenge rejection remain unverified in this local pass;
both activation flags stay `0`. Acceptance does not prove inbox routing.

### Responses and no-replay contract

Responses are JSON, no-store, with stable safe codes and optional local invalid
field names only. No message, email, recipient, token, provider URL, raw error or
secret is returned/logged. CORS still permits only the configured approved origin,
POST, and Content-Type/Idempotency-Key; it exposes Retry-After without credentials.

| Response | Meaning |
| --- | --- |
| 202 `provider_accepted` | Formspree accepted the submission, not guaranteed Gmail/inbox delivery. Never display "delivered". |
| 400 `invalid_request`, `invalid_fields`, `invalid_idempotency_key` | Local input validation failed. |
| 403 origin/preflight errors; 404 `not_found`; 405 method error | Outside the approved API contract. |
| 408 `request_timeout`; 413 `payload_too_large`; 415 `unsupported_content_type` | Rejected before provider submission. |
| 429 `rate_limited`; 503 `contact_busy` | Local capacity failure; observe Retry-After, preserving any earlier uncertainty. |
| 503 `contact_unavailable` | Disabled or configuration incomplete. |
| 422 `provider_validation_failed` | Formspree returned 400/422, including native CAPTCHA rejection; no raw provider fields/errors exposed. Exact live CAPTCHA status/code is not assumed. |
| 429 `provider_rate_limited` | Formspree returned 429. Retry-After is advisory; this key will not dispatch again. |
| 502 `delivery_unavailable` | Provider rejected/configuration failed (401/403/404/405). |
| 503 `delivery_uncertain` | Timeout, network loss, 5xx, redirect, or unexpected response: submission may have been accepted. No automatic replay. |
| 409 `request_in_progress`, `idempotency_conflict`, `retry_window_closed`, `submission_history_unavailable`, `challenge_already_submitted` | Stop automatic retries; preserve draft/key and reconcile through a direct channel. The last code prevents forwarding the same token under another key. |

Acceptance requires 2xx and a nonempty string `next`, with no error/payment or
contradictory failure fields. Formspree's official client uses `next` to identify
success; this adapter neither follows nor exposes that URL. A generic 200, HTML
page, payment continuation or malformed body is not assumed successful.
See the [official submission client](https://github.com/formspree/formspree-js/blob/main/packages/formspree-core/src/core.ts)
and [response types](https://github.com/formspree/formspree-js/blob/main/packages/formspree-core/src/submission.ts).

No Resend-style provider idempotency is assumed. The local key is marked attempted
**before dispatch**. Once attempted, accepted/rejected/uncertain results are cached
and the same key can never issue another Formspree POST in that process. Every
post-dispatch result has `retryable:false`, including provider rate limits. An
in-flight duplicate also has `retryable:false`. Retry-After is not permission to
replay. Only failures known to occur before dispatch can be retried with the same
key and a fresh challenge; even then, prefer a user-activated retry.

The payload fingerprint excludes the challenge: a refreshed token on the same
key cannot bypass a cached result. A separate keyed token digest is reserved
before dispatch for 61 minutes in a bounded map, preventing a second dispatch
under another key. This local duplicate guard does not verify or consume the
token. No raw token or message is retained in the receipt/digest maps; raw values
exist only while handling the request and forwarding it to Formspree.

Keys expire after 60 minutes and allow at most 60 seconds of future skew. On a
cache miss, `key timestamp - 60 seconds` must be later than this process's start.
This conservatively blocks pre-restart keys (including future-skew keys) instead
of resending after memory loss. Accurate clients must create new keys more than
60 seconds after startup; slow client clocks extend that interval. An early key
remains rejected even after waiting. Do not automatically replace an uncertain
key, alter its timestamp, or regenerate it after a restart/error. Any new send
requires explicit visitor intent after resolving the earlier uncertain result.

This is **not distributed or durable exactly-once delivery**. Concurrent/overlapping
processes can have separate caches; an older still-running instance can accept
a key created for another instance. Production must remain blocked until a
single-writer/no-overlap deployment procedure or separately approved durable
coordination is established. No database migration/storage was added. Keep clocks
synchronized. A client network failure is uncertain even without an API response;
it must not automatically retry the POST or clear the draft. Later errors never
prove an earlier request was unsent. Manual Formspree/inbox reconciliation is
required for unresolved submissions; the management API is not used.

### Render proxy and single-instance operation

The stated deployment (one Render instance, one Node process) is compatible during
steady operation. This pass did not re-inspect live Render settings. Multiple
workers/instances are not supported by these in-memory limits. Even one configured
instance can overlap old/new processes during Render deploys and restarts; see
[Render deployment behavior](https://render.com/docs/deploys). Startup key guards
reduce replay after memory loss but do not coordinate overlapping processes.

Before activation, approve a disable-and-drain procedure for every later release:

1. Under separate production approval, roll out `CONTACT_ENABLED=0`. Wait until all
   previously enabled processes have stopped and in-flight requests have settled.
   A single observed 503 is not proof that every old process has drained.
2. Confirm the next release has only one Node writer and no enabled predecessor.
   Then perform the separately approved enabling release. Any overlapping old
   process must already be disabled. Allow the startup key guard interval.
3. Apply this process to planned restarts and subsequent deployments. Review how
   Auto-Deploy will be controlled before activating Contact; an automatic release
   while enabled would bypass the procedure. No Auto-Deploy setting changed here.
   If no-overlap cannot be established, keep Contact disabled pending separately
   approved durable coordination. Unexpected restarts may lose rate-limit history;
   old submission keys still fail closed. Do not automatically regenerate them.

Rate limiting deliberately uses `req.socket.remoteAddress`, not caller-controlled
Forwarded/X-Forwarded-For/CF-Connecting-IP. Render terminates proxy traffic, so a
socket peer can represent many visitors; the 5-per-15-minute bucket may reject
legitimate shared traffic. See [Render proxy/IP behavior](https://render.com/articles/how-render-handles-ddos-attacks).
The global cap remains 30 attempts per 15 minutes. No shared `trust proxy` or
global middleware was changed. Accept this conservative limit explicitly before
activation, or scope a separate verified proxy-chain design; do not blindly trust
forwarded headers for a more generous limit.

### Preserved limits and privacy

- 5 attempts per socket peer and 30 globally per 15 minutes; 4 concurrent requests
  including uploads. 1024 peer buckets, 1000 receipt records and 1000 token digests.
  Full maps reject new work rather than evict active protection. Expiry cleanup
  is lazy. Rate limits/caches reset on process restart; forwarded IPs remain untrusted.
- Upload: 48 KiB/5 seconds. Formspree (including its CAPTCHA processing): 8 seconds. Whole
  request: 18 seconds. Provider response cap: 16 KiB with body-read deadlines.
  Abort on disconnect/deadline; a possible submission remains uncertain.
- Render proxy peers may group visitors under one restrictive limit. Verify the
  actual proxy/traffic boundary before activation; shared `trust proxy` is unchanged.
- Formspree stores submitted personal data and sends notifications according to
  its configured workflow. Review retention, inbox access, spam routing, quotas,
  privacy notice and notification template. Keep unrelated integrations/autoresponses
  off unless separately approved. Infrastructure logging must not capture bodies
  or secrets. This module has no message-bearing diagnostics or content logs.

### Activation checklist (not executed)

1. Approve the Formspree form and confirm its verified Voodoo Media/Gmail recipient,
   notifications, quota and retention. Configure only the approved form ID.
2. Configure the approved Cloudflare widget hostname/public site key and put its
   matching secret in Formspree only. Enable Formspree CAPTCHA with Turnstile.
   Keep Formspree Restrict to Domain disabled; retain Cloudflare hostname controls.
3. Approve the single-writer disable-and-drain procedure and conservative proxy
   rate limits above. If either required protection cannot be established, stop.
4. Provision the form ID, stable fingerprint secret and V3 origin allowlist.
   Keep both CONTACT_ENABLED and CONTACT_FORMSPREE_PROXY_APPROVED at `0` until the
   review is approved. No provider setting is automatically changed by these flags.
5. In a later frontend pass, implement the public-site-key widget, send its
   unverified token as `turnstileToken`, and implement safe response mapping,
   retained draft, stable key and deliberate retries. Never replay uncertain submissions.
6. Only under separate approval, verify native rejection of missing/invalid/expired/
   reused tokens, then perform a controlled acceptance/inbox and Reply-To check.
   Inspect spam routing and notification rendering before authorizing activation.
   Do not start the normal backend for read-only preflight: existing startup still
   applies its unrelated database initialization/migrations.
7. Disable intake with CONTACT_ENABLED=0 under an approved restart/deployment.
   This cannot recall accepted submissions; reconcile uncertainty before resending.

### Local verification

`node --test scripts/test-contact.js` uses synthetic Formspree responses/tokens
and loopback HTTP only; native fetch is blocked. It never loads server startup,
db.js or .env. Syntax checks cover contact.js, server.js and scripts/test-contact.js.
CON-04B on Node 22.21.0: Contact 79/79; Calendar 43/43; database guards 38/38;
Import Reporting 22/22; Wrestling diagnostics 11/11. Wrestling photo totals remain
14/16: the two existing mocks lack `res.locals.v3AdminSessionAuthorized` (same
failure recorded in CON-04/04A); server.js and those tests are unchanged in CON-04B.

GO for local adapter review. NO-GO for production activation until actual native
CAPTCHA rejection, form configuration, frontend integration, proxy limit acceptance
and deployment-overlap safeguards are verified and separately approved.
No live Formspree submission or actual email was used for verification.


## Durable Music People relationships

The linked-album caption relationship population is persisted in the existing
`stats_snapshots` JSONB row `music / people / relationship_population:v1`. No
new table, migration, initializer, or scheduled service is introduced. The versioned
complete envelope retains its original verification time, identity hashes for every
known person (including unmatched verified-zero people), safe coverage counters, and
only the finalized relationship fields already used by the public People DTO. Raw
Sheet/Show blobs and credentials are not stored. Generic stats payload readers and
summary-health counts exclude this exact private namespace.

A single shared startup/first-request restore reads a matching snapshot without
provider access. Its source fingerprint covers IDs, names, aliases, and actual
Show/album matching inputs; a changed source cannot reuse old authority. List and
Detail use the same population. Row identity checks also prevent an SQL-row/cache
race from attaching another identity's counts or photos.

Same-source TTL expiry serves the original verified snapshot as `ready` with
`stale: true` while a background refresh runs. Refresh failure leaves that snapshot
and the durable row intact, reports separate `refresh_status`/`refresh_reason` and
`refresh_retry_allowed`, and does not restart on every GET. An intentional existing
`retry_relationships=1` request may retry after workers drain; it first reconciles
a durable result in case a prior COMMIT succeeded but its acknowledgement was lost.
Source-read failure withholds authority until source identity can be checked again.

Publication uses a short READ COMMITTED transaction, source SHARE locks and a
namespace-only transaction advisory lock (3s lock wait, 10s statements), then a fresh
source check and one atomic replacement. A later-started complete snapshot wins over
an older concurrent completion. Provider requests never hold those DB locks. Existing
album/page limits and two-worker scheduling remain; each People provider request has
a 45s abort covering fetch/body completion.

Before deployment, verify the application's existing role can read source/snapshot
rows, take these bounded locks, and insert/update the snapshot row. Local regressions
use staged fake PostgreSQL, synthetic provider data, and blocked sockets; they do not
prove production role privileges or execute a real migration:

`node --test scripts/test-music-people-readiness.js scripts/test-music-people-persistence.js`

### Snapshot publication recovery and storage bounds

Large populations now intern identical finalized photograph records and store the
versioned envelope as an opaque `gzip_json_v1` JSONB wrapper, with indexed photo
references, original ordering, byte length and SHA-256 integrity checks. New code
also reads prior plain envelopes. Old f17 code cannot read this packed format:
rolling back to it after a packed publication is not a safe recovery plan. Only a
format-compatible fallback retaining the private-namespace exclusions is supported.
Any separate rebuild plan requires review and approval and must not reintroduce
the confirmed failed large-UPSERT path.

Indexed JSON and decompression are bounded at 128 MiB; stored JSONB is bounded at
8 MiB. Compression output is bounded before base64/string copies. These bounds
are resource protections, not an RSS guarantee: building, indexing and validating
a population still requires memory. A separate synthetic Node run under
`--max-old-space-size=384` used 910 People, 245 Shows, 494 albums, 16,000 distinct
photographs and 128,000 per-person photo records. Expanded relationships measured
200,546,755 bytes, indexed JSON 22,341,447 bytes and stored JSON 3,730,000 bytes;
peak process RSS was 326,932 KiB (about 319.3 MiB). The photographs/distribution
are test data, not production measurements or PostgreSQL acceptance evidence.

A completed, source-valid population is retained in process after failed
publication. Intentional Retry reconciles the durable row first, then may publish
the retained candidate without repeating provider work. Its original completion/
verification time is preserved; publication retries do not renew freshness.
The old f17 process Map is not durable and cannot survive a deploy/restart.
Sanitized publication diagnostics report stage, safe error/SQLSTATE codes,
JSON/stored byte counts, elapsed time and COMMIT acknowledgement; transaction
and fresh-connection durable readbacks must pass before authority is attached.

Local tests cover disconnects, uncertain COMMIT, integrity/readback failures and
a nonzero packed multi-page candidate reused without additional provider calls.
They do not establish the cause of the observed PostgreSQL backend SIGKILL,
prove an OOM, or show that compression fixes production. No real PostgreSQL
acceptance has run. A separately approved production check must cover one initial
new-process build if no compatible snapshot exists, then one controlled recovery/
restart and verification of original timestamps, List/Detail parity and no rescan.

`node --test scripts/test-db-resilience.js scripts/test-music-people-readiness.js scripts/test-music-people-persistence.js scripts/test-music-people-snapshot-recovery.js`

Run the memory fixture separately so rejection-cap tests do not contaminate peak RSS:

`node --max-old-space-size=384 --test --test-name-pattern="mixed production-shaped" scripts/test-music-people-snapshot-recovery.js`

## Facebook connection (SP3)

`GET /api/admin/facebook/status` and bodyless `POST /api/admin/facebook/oauth/start`
require the existing V3 Admin Bearer session, exact frontend Origin and
`X-V3-Admin-Request: 1`. Legacy tokens/development bypass cannot authorize them.
Session validation is read-only. Shared Admin/Todoist behavior is unchanged.

Start returns an expiring `authorization_url` pointing to the backend's one-use
`GET /api/facebook/oauth/authorize?request=...` bridge. Open it in a new tab to keep
the source Admin's memory-only session. The first-party bridge sets a host-only,
Secure, HttpOnly, SameSite=Lax cookie scoped to `/api/facebook/oauth/callback`, then
redirects to Meta. Protected requests use `credentials: omit`; no third-party cookie
is needed. The callback consumes hashed state and browser nonce once, rechecks the
initiating Admin session, validates the target Page and permissions, then saves the
Page token encrypted. Launch/state expire after five minutes, persist across backend
restarts, and never store raw tickets, nonce, state, authorization codes or user tokens.

The fixed callback is **`https://vmpix-data.onrender.com/api/facebook/oauth/callback`**.
The fixed return is `https://vmpix-v3.onrender.com/admin?station=system` plus a safe
`#facebook=connected` or allowlisted error hint. That hint is never connection proof;
a fresh callback tab requires ordinary Admin sign-in. Requests cannot choose a return
URL, Page, scopes or callback. No OAuth/publishing actions occur at startup.

Status returns `not_configured`, `not_connected`, or `connected`, plus `configured`,
`connected`, presence-only `configuration.required/present/missing`,
`configuration.valid/error_code`, and a safe top-level `error_code`. The connection
contains only `evidence: "none" | "meta_validated"`, Page `{id,name}`, `validated_at`
and `expires_at`; no credential values. Connected requires decryptable, matching,
unexpired V3 credentials and Meta validation no older than five minutes. Stale checks
are deduplicated in-process. Missing/corrupt/expired/mismatched data, unavailable Meta
or missing schema fail closed. A failed reconnect keeps the previous credential;
a genuine consumed attempt may record an allowlisted error. Unsolicited bad state
cannot change stored errors. Token expiry `0` for Page tokens is treated as unknown,
not irrevocable; absent data-access expiry is also unknown and revalidation remains
required. There is no publishing, disconnect, automatic token refresh, Instagram or
V2 token migration in SP3. `capabilities.publishing` remains false.

Manual provisioning (none of these settings or database changes were executed):

1. In the backend Render environment, provide `META_APP_ID`, `META_APP_SECRET`,
   `META_GRAPH_VERSION` (current starter `v27.0`), `META_REDIRECT_URI` (exact callback
   above), `FACEBOOK_PAGE_ID_TARGET`, `FACEBOOK_TOKEN_ENCRYPTION_KEY`, and the existing
   `DATABASE_URL`. Values must stay out of Git, browser configuration and logs.
   The encryption key must be canonical base64 of 32 cryptographically random bytes,
   separate from Todoist/Admin/Meta credentials. Preserve it across restarts. Key,
   app, Page, graph-version or callback changes invalidate prior credential evidence;
   coordinate key rotation with reauthorization.
2. Apply `facebook-schema.sql` explicitly to the V3 database after reviewing the
   target. It requires existing `admin_sessions`; app startup never executes schema.
   The dedicated PostgreSQL tables store single-use hashes and AES-256-GCM Page-token
   envelopes with random 12-byte IVs, authentication tags, and configuration/purpose
   bound additional authenticated data. No plaintext token store is created.
3. In Meta Facebook Login, register the exact callback as a Valid OAuth Redirect URI.
   Request exactly `pages_show_list`, `pages_read_engagement`, and `pages_manage_posts`.
   The operator must hold the Page's `CREATE_CONTENT` task and, for development or
   Standard Access testing, an appropriate app role. Non-role users require the
   applicable Advanced Access/App Review. No Business or Instagram permissions are
   requested. Token exchange follows the documented server-side Graph GET flow.
4. Render **Save only** retains environment edits without deploying; running services
   use them only after a separately authorized deployment. Keep callback/launch query
   strings out of infrastructure access logs as they carry short-lived OAuth material.
   Application errors never log provider URLs/bodies, secrets, codes or state.

Provider requests have an 8-second maximum per call, no redirects/retries, a 1 MiB
response cap and at most five Page-list pages. Status has a 12-second total deadline;
callback has 30 seconds. PostgreSQL queries have a 5-second client bound. Atomic state
consumption precedes any exchange; final save rechecks the active Admin session and
compares the prior credential version. An ambiguous exchange is never replayed.

Safe errors: `AUTH_STATE`, `AUTH_DENIED`, `AUTH_SESSION`, `AUTH_CONFIG`, `AUTH_EXCHANGE`,
`AUTH_PERMISSION`, `AUTH_TARGET`, `AUTH_TOKEN`, `AUTH_PROVIDER`, `AUTH_STORAGE`,
`AUTH_CONFLICT`. Schema/storage unavailability is `AUTH_STORAGE`, never Connected.

Focused controlled checks: `node --test scripts/test-facebook-status.js scripts/test-facebook-oauth.js`.
The original SP3 checks used synthetic Admin sessions, fake persistence, captured
SQL and mocked Meta responses: 37 controlled tests passed. The later focused Page-name
persistence correction also passed its targeted regression check. Live Meta OAuth
and production schema application have not been exercised.

### SP3.1 isolated PostgreSQL verification

The credential-free local report `vmpix-sp31-test-result.json` records PASS on
December 11, 2026 at 2:53 PM America/New_York: 5 tests passed, zero failed, zero
skipped, exit code 0. The run used only `127.0.0.1:55433`, database/owner
`vmpix_wrestling_b3_test`, and the opt-in `scripts/test-facebook-postgres.js` fixture.
The current schema, auth/store files and fixture predate that successful report;
the SP3.1 review reused this result rather than rerunning successful checks.

The fixture validates the local database identity before creating a randomly named
isolated schema, and removes only that schema afterward. It uses synthetic tokens
and a random test encryption key, never the Render encryption key. Verified behavior:

- Repeated schema application, including reapplication after records exist, preserves
  connection/attempt contents and timestamps.
- Ciphertext does not contain the synthetic plaintext token; decryption and readback
  through a new store instance succeed, while a different key fails closed.
- Launch tickets and OAuth state are single-use; concurrent consumption succeeds
  exactly once. Nonce/configuration binding and initiating-session ownership hold.
- Expired attempts and revoked, expired or idle initiating sessions fail closed;
  the original active Admin session is unchanged.
- Failed reconnects and stale concurrent saves preserve the valid connection.

This closes the local PostgreSQL verification hold. It does not establish production
recovery availability, production object compatibility, or live Meta authorization.

### Production schema procedure — pending explicit approval

1. Confirm recovery availability and the intended production database, schema and
   provisioning role through the existing secure connection method. Use read-only
   checks for `current_database()`, `current_user`, `current_schema()` and
   `current_setting('search_path')`; confirm the resolved `admin_sessions` belongs to
   the intended schema and has the expected UUID primary key/session columns.
   Confirm schema ownership and the application's required table privileges. Keep
   credentials out of commands/logs; the encryption key is not needed for DDL.
2. Inspect definitions of any existing `facebook_connections`,
   `facebook_oauth_attempts` and `facebook_oauth_attempts_expiry_idx`. `IF NOT EXISTS`
   does not validate compatible columns, constraints or index definitions. Stop on
   a mismatch and prepare a separately reviewed migration; do not drop or truncate
   existing objects. Record counts if these tables already contain records.
3. Using the verified secure production connection settings, apply only
   `facebook-schema.sql`. The example below assumes preflight confirmed **public**
   as the intended schema; otherwise use the separately confirmed schema identifier.
   Pinning the schema prevents unqualified DDL from following an unexpected search
   path. The file already owns its transaction; do not add `--single-transaction`
   and do not apply the entire `schema.sql`.

   ```powershell
   psql -X -v ON_ERROR_STOP=1 --command="SET search_path=public; SET lock_timeout='5s'; SET statement_timeout='60s';" --file="C:\Users\deysx\Documents\GitHub\VMPix-V3-Data\facebook-schema.sql"
   ```

4. Verify both table definitions in the approved schema: primary/unique keys, check
   constraints, the `admin_sessions` foreign key, expiry index, ownership and runtime
   permissions. Newly created tables should be empty; reapplication must preserve
   existing record counts. Inspect metadata/counts only, not stored credentials.
5. On an error before commit, `ON_ERROR_STOP` exits and the open transaction rolls
   back when the connection closes. Investigate before retrying. After a successful
   commit, do not drop the tables to recover from an application issue; stop and use
   the separately approved recovery process if needed. Preserve the encryption key.
   Deployment and live OAuth remain separate approval steps.

References: [Meta manual login flow](https://developers.facebook.com/documentation/facebook-login/guides/advanced/manual-flow),
[long-lived tokens](https://developers.facebook.com/documentation/facebook-login/guides/access-tokens/get-long-lived),
[Page permissions](https://developers.facebook.com/docs/graph-api/reference/page/feed/),
[token validation](https://developers.facebook.com/docs/graph-api/reference/debug_token/),
[app roles](https://developers.facebook.com/documentation/development/build-and-test/app-roles),
[Render environment settings](https://render.com/docs/configure-environment-variables).
