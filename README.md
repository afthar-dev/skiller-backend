# skiller-backend

NestJS 11 + Prisma (PostgreSQL 16) + Redis 7 + BullMQ backend for the Skiller platform. Two processes share one codebase:

- **API** (`dist/main.js`): HTTP, everything under `/v1`.
- **Worker** (`dist/worker.js`): BullMQ processors (mail, media transcoding to HLS, outbox relay, cleanup, Razorpay / RazorpayX webhook processing, hold release, invoices, payouts, reconciliation, promo campaign sending, the 03:00 IST analytics rollup). Needs `ffmpeg`/`ffprobe`.

A Cloudflare Worker in `edge/playback-gate` gates private HLS playback (see its own tests via `pnpm test:edge`).

## Setup

Requirements: Node 24, pnpm 10.17.1 (`corepack enable`), Docker (tests start Postgres, Redis and MinIO with Testcontainers).

```bash
pnpm install
cp .env.example .env            # fill in secrets; see the table below
pnpm db:generate                # prisma client
# local Postgres + Redis (Redis must be noeviction, see Operations notes)
docker run -d --name skiller-pg -e POSTGRES_USER=skiller -e POSTGRES_PASSWORD=skiller -e POSTGRES_DB=skiller -p 5432:5432 postgres:16-alpine
docker run -d --name skiller-redis -p 6379:6379 redis:7-alpine redis-server --maxmemory-policy noeviction
pnpm prisma migrate deploy && pnpm db:seed   # schema + permissions, system roles, SUPER_ADMIN_EMAIL user
pnpm dev                        # API with watch, http://localhost:4000/v1/docs (Swagger UI, non-production only)
pnpm start:worker               # after `pnpm build`
```

## Environment variables

Validated at boot (`src/common/config/config.schema.ts`); the process exits with a `ConfigError` listing every problem.

| Variable | Required | Notes |
| --- | --- | --- |
| `NODE_ENV` | no | `development` (default), `test`, `production`. Production: JSON logs, no Swagger UI, hidden 5xx messages. |
| `PORT` | no | Default `4000`. |
| `DATABASE_URL`, `REDIS_URL` | yes | Postgres / Redis connection URLs. |
| `JWT_SECRET`, `OTP_PEPPER`, `PLAYBACK_SECRET` | yes | Each at least 32 random characters. Rotating `JWT_SECRET` signs everyone out; `PLAYBACK_SECRET` must match the edge gate. |
| `CORS_ORIGINS` | yes | Comma-separated allowed web origins (credentials are allowed). In production each must be a bare `https://` origin equal to `COOKIE_DOMAIN` or a subdomain of it; `*`, `http://` and paths make the API refuse to start. |
| `WEB_BASE_URL` | yes | Public web app URL, used for links in emails. |
| `API_BASE_URL` | **yes when `NODE_ENV=production`** | Public URL of this API, used for the unsubscribe link in promotional email (`<API_BASE_URL>/v1/unsubscribe?t=`). The server refuses to start in production without it; elsewhere it defaults to `WEB_BASE_URL`. |
| `COOKIE_DOMAIN` | yes | Domain of the `skiller_rt` refresh cookie. |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | yes | Cloudflare R2 (or MinIO) credentials. |
| `R2_PUBLIC_BUCKET`, `R2_PRIVATE_BUCKET` | yes | Public assets (avatars, logos, ...) and private sources / lesson HLS. |
| `R2_PUBLIC_BASE_URL` | yes | Public URL prefix of the public bucket. |
| `R2_PLAYBACK_BASE_URL` | yes | Base URL of the edge playback gate. |
| `R2_ENDPOINT` | no | S3 endpoint override (MinIO locally). |
| `RESEND_API_KEY`, `RESEND_FROM_ADDRESS`, `RESEND_WEBHOOK_SECRET` | yes | Transactional mail and its delivery webhook (`POST /v1/webhooks/resend`). |
| `RESEND_BASE_URL` | no | Points the Resend client at a fake server for tests and local development (default `https://api.resend.com`). Startup fails if it is set with `NODE_ENV=production`. |
| `RAZORPAY_BASE_URL` | no | Points the Razorpay client at a fake server for tests and local development (default `https://api.razorpay.com/v1`). Startup fails if it is set with `NODE_ENV=production`. |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | yes | Razorpay API credentials (orders, refunds, subscriptions). Use test-mode keys outside production. |
| `RAZORPAY_WEBHOOK_SECRET` | yes | Secret of the Razorpay dashboard webhook; verifies `X-Razorpay-Signature` on `POST /v1/webhooks/razorpay`. |
| `RAZORPAYX_ACCOUNT_NUMBER`, `RAZORPAYX_WEBHOOK_SECRET` | no | RazorpayX payout account number, and the secret verifying `POST /v1/webhooks/razorpayx` (must differ from `RAZORPAY_WEBHOOK_SECRET`). Leave both out to pay sellers by hand: payouts are MANUAL by default (see Payouts below). While the secret is unset the RazorpayX webhook answers 503 `WEBHOOK_NOT_CONFIGURED` to everything, and `payout_method` cannot be switched to RAZORPAYX. |
| `KYC_PEPPER` | no | 32+ character secret keying the HMAC of PAN numbers (duplicate-PAN detection); defaults to `OTP_PEPPER`. Changing it stops old accounts matching new ones. |
| `SUPER_ADMIN_EMAIL` | yes | Gets the `super_admin` role at seed time. |
| `TRUST_PROXY` | no | Reverse-proxy hops in front of the API (default `0`). |
| `ORIGIN_SHARED_SECRET` | no (required in production when `TRUST_PROXY` > 1) | 32+ character secret. When set, only requests carrying it in `X-Skiller-Origin` are served (`/v1/health` and `/v1/ready` excepted); Cloudflare adds the header. Blocks direct access to the platform hostname, which could otherwise spoof `X-Forwarded-For`. See `docs/HOSTING.md`. |
| `SSR_SHARED_SECRET` | no | 32+ character secret shared with the web app's server (a server-only variable, never in browser code). A request with it in `X-Skiller-Server` may name the visitor in `X-Skiller-Client-Ip`: per-IP rate limits then count that address, and a `@Public` GET (or a signed-out `@OptionalAuth` GET) with no client IP is not rate-limited. Without the secret both headers are ignored. |
| `SENTRY_DSN` | no | Enables Sentry. Only server errors (status >= 500) are reported. |
| `LOG_LEVEL` | no | Pino level, default `info`. |
| `FFMPEG_PATH`, `FFPROBE_PATH` | no | Worker only; default `ffmpeg` / `ffprobe` on `PATH`. |

## Payments: Razorpay and RazorpayX

Money is integer **paise** everywhere (`BigInt` in the database, decimal **strings** in JSON: `{ "amountPaise": "123400" }`; the OpenAPI `Money` schema is `^-?[0-9]+$`). Every movement is a double-entry ledger entry posted by `LedgerService.post`; the API never edits a balance directly.

Two Razorpay products are used, with separate webhooks and **different secrets** (the app refuses to boot if they are equal):

| | Razorpay (payments, refunds, subscriptions) | RazorpayX (payouts) |
| --- | --- | --- |
| Credentials | `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` (also used to call RazorpayX) | `RAZORPAYX_ACCOUNT_NUMBER` (the current account payouts debit) |
| Webhook URL | `https://<api-host>/v1/webhooks/razorpay` | `https://<api-host>/v1/webhooks/razorpayx` |
| Webhook secret | `RAZORPAY_WEBHOOK_SECRET` | `RAZORPAYX_WEBHOOK_SECRET` |
| Events to subscribe | `payment.captured`, `payment.failed`, `refund.processed`, `refund.failed`, `subscription.activated`, `subscription.charged`, `subscription.pending`, `subscription.halted`, `subscription.cancelled`, `subscription.completed` | `payout.processed`, `payout.reversed`, `payout.failed`, `payout.rejected`, `fund_account.validation.completed`, `fund_account.validation.failed` |

Setup:

1. Razorpay dashboard, Settings, API keys: create a key pair (test mode first) and put it in `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET`.
2. Settings, Webhooks: add the `/v1/webhooks/razorpay` URL with its own secret (`RAZORPAY_WEBHOOK_SECRET`) and the events above. Do not reuse the API key secret.
3. RazorpayX dashboard: note the current account number (`RAZORPAYX_ACCOUNT_NUMBER`), add the `/v1/webhooks/razorpayx` URL with a **different** secret (`RAZORPAYX_WEBHOOK_SECRET`) and its events.
4. Webhooks are verified on the raw body (HMAC-SHA256), stored once per `X-Razorpay-Event-Id` (and per body hash), then processed by the `billing` queue; a failed event is retried and kept for replay. A payout.* / fund_account.* event arriving on the Razorpay endpoint is ignored.
5. Run the worker: payments are fulfilled, refunds finished and payouts settled there, not in the API.

RazorpayX is optional: without `RAZORPAYX_ACCOUNT_NUMBER` / `RAZORPAYX_WEBHOOK_SECRET` the app runs with manual payouts (step 3 and the RazorpayX column above can wait).

### Payouts: MANUAL or RAZORPAYX

The `payout_method` setting (admin settings, `settings.manage`, step-up, audited) decides how **approved** payouts are paid. Default `MANUAL`. Everything before approval is the same either way: the seller requests (balance, holds, KYC / PAN, cooldown, review flags, minimum and UPI limits all apply; the amount moves AVAILABLE -> PAYOUT_LOCKED), and finance approves (`payout.approve`, step-up, the requester cannot approve).

- **Each payout keeps the method it was approved under** (`payouts.method`, stamped at approval; rows from before this existed are `RAZORPAYX`). Changing the setting never moves a payout already approved: the send job and the 5-minute redrive skip every MANUAL payout, and a RAZORPAYX payout keeps going through RazorpayX (if the RazorpayX settings are removed meanwhile it stays APPROVED and is retried; nothing is refunded).
- **MANUAL**: approval leaves the payout `APPROVED` with `method: "MANUAL"`, meaning "waiting for finance to transfer it" (no job is queued). Finance opens the payout, reads the transfer details (`GET /v1/admin/payouts/:id/transfer-details`, `payout.approve`, every read audited: holder, IFSC and full account number, or the full UPI id, and the net amount), transfers the net amount from the bank, then either
  - `POST /v1/admin/payouts/:id/mark-paid { "utr", "note"? }`: posts exactly the settlement a processed RazorpayX payout posts (PAYOUT_LOCKED -amount, GATEWAY_CLEARING +net, TAX_PAYABLE +TDS), status `PAID` with the UTR, and the seller gets the usual "payout sent" notification with the reference; or
  - `POST /v1/admin/payouts/:id/mark-failed { "note" }`: the locked amount returns to AVAILABLE (entry `payout_failed`), status `FAILED` (`MANUAL_TRANSFER_FAILED`), the seller is told.

  Both need `payout.approve` and a step-up, are audited (`payout.mark_paid` / `payout.mark_failed`), must be done by someone other than the approver or the requester (403 `PAYOUT_SELF_SETTLEMENT`, the same maker-checker rule as resolving a MANUAL_REVIEW payout), and run under the payout row lock: a repeat (double click) with the same UTR returns the paid payout unchanged; anything else on a payout that is not an approved MANUAL one is 409 `PAYOUT_NOT_AWAITING_TRANSFER`.
- **Payout accounts under MANUAL** are stored without calling RazorpayX: no contact, fund account or penny drop. They are usable at once (status VERIFIED, `source: "MANUAL"` = not verified by RazorpayX; duplicate-PAN flags and the 24 h replacement cooldown still apply). The full account number / UPI id is kept AES-256-GCM encrypted (`payout_accounts.transferDetails`, key derived from `KYC_PEPPER`, so rotating that pepper makes stored details unreadable and those sellers must add their account again); API views stay masked. Accounts added under RAZORPAYX keep the old rule (full details only ever go to RazorpayX).
- **Switching methods and accounts**: an account must suit the method it is paid by. Under RAZORPAYX an account captured under MANUAL has no RazorpayX fund account; under MANUAL an account made at RazorpayX has no stored details. A new request and an approval are both refused with 409 `PAYOUT_ACCOUNT_SETUP_REQUIRED`, and the seller adds the account again (which sets it up for the current method, with the usual 24 h pause). Creating the RazorpayX fund account automatically on first send was rejected: it would pay an account RazorpayX never validated (no penny drop, no name match).
- **Finance summary** counts manual payouts in paid / pending like any other, plus `payoutsAwaitingTransferPaise` / `Count` (MANUAL payouts approved and not yet marked). **Reconciliation** has a `manualPayouts` section (paid / failed that day, still awaiting transfer as information, and a PAID manual payout without a UTR counted as a mismatch); their ledger entries are checked with everything else. The analytics `payouts_paid_paise` series includes them.

Idempotency: `POST /v1/checkout`, `POST /v1/wallet/payouts` and `POST /v1/orders/:id/refund-requests` need an `Idempotency-Key` header (responses replay for 24 h). Towards Razorpay the refund id is sent as `X-Refund-Idempotency` and the payout id as `X-Payout-Idempotency` (and as the payout's `reference_id`).

### Platform settings

Stored in `platform_settings` (admin API), read through a typed registry; the default applies until a value is set:

| Key | Default | Meaning |
| --- | --- | --- |
| `hold_days` | `7` | Days a seller's share stays PENDING before it becomes AVAILABLE. |
| `gst_bps` | `1800` | GST rate (18%). Platform fees and subscription prices are GST-**inclusive**. |
| `tds_bps` | `0` | TDS withheld on payouts, in basis points. Keep 0 until the CA confirms (see checklist). |
| `min_payout_paise` | `50000` | Smallest payout request (INR 500). |
| `upi_max_payout_paise` | `10000000` | Largest single UPI payout (INR 1,00,000); above it the creator must use a bank account. |
| `payout_method` | `MANUAL` | `MANUAL`: finance transfers approved payouts by hand and marks them paid (UTR) or failed. `RAZORPAYX`: approved payouts are sent through RazorpayX. Refused with 409 `PAYOUT_METHOD_NOT_CONFIGURED` until the RazorpayX settings are set. See Payouts below. |
| `platform_legal_name` | `Skiller` | Legal name printed on invoices and credit notes. |
| `platform_address` | empty | Registered address printed on invoices and credit notes. |
| `platform_state_code` | empty | Two-digit GST state code (place of supply). |
| `platform_gstin` | empty | 15-character GSTIN; empty prints "GSTIN: applied for". |
| `sac_code` | `998439` | Service accounting code on invoices. |
| `max_upload_mb_course_lesson` | `5120` | Largest lesson video upload, MB. |
| `reel_max_seconds` | `90` | Longest reel. |
| `report_autohide_threshold` | `5` | Distinct members who must report the same content before it is hidden until a moderator decides. |
| `promo_send_per_second` | `8` | Promotional emails sent per second (the Resend plan's limit; 1 to 500). Applies to the `mail-promo` queue only; takes effect within a minute, no restart. |
| `marketing_opt_in_required` | `false` | `true` sends promotional campaigns only to members who set the `marketing_opt_in` preference; `false` to everyone who has not unsubscribed. Ask your lawyer whether the DPDP Act requires opt-in. |

### Finance operations

- **Nightly reconciliation** (worker, 02:00 India time, `maintenance` queue): for the previous IST day it compares Razorpay's captured payments with PAID / REFUNDED orders and subscription charges (by payment id and amount), checks settlements (a failed settlement, or more settled than the books ever took in), checks the ledger in SQL (all lines sum to 0, every `account_balances` row equals its lines, every entry of the day sums to 0), and fetches payouts and refunds stuck `PROCESSING` for over 2 hours from the provider, applying their final status through the same code as the webhooks. One `reconciliation_runs` row per date (rerunning a day updates it). `MISMATCH` or `ERROR` notifies every `finance_admin` and reports to Sentry. Run a day by hand with `POST /v1/admin/finance/reconciliation/run { "date": "YYYY-MM-DD" }` (`finance.reconcile`, step-up, audited); `GET /v1/admin/finance/reconciliation` lists runs.
- **Finance summary**: `GET /v1/admin/finance/summary?from&to` (`finance.view`, IST days, default last 30): GMV, platform revenue, tax payable, refunds, payouts paid / pending, paid subscribers. Every number is a ledger or money-table sum.
- **Admin lists** (filters + cursor pagination): `/v1/admin/orders`, `/subscriptions` (`billing.view_any`), `/refunds` (`billing.refund`), `/payouts`, `/payout-accounts` (`wallet.view_any`).
- **Coupons**: platform coupons at `/v1/admin/coupons` (`billing.coupons.manage`, step-up, audited); creators manage their own at `/v1/coupons/mine` (needs a plan with creator coupons).
- **Payout account review flags** (DUPLICATE_PAN, NAME_MISMATCH) block both new payout requests (409 `PAYOUT_ACCOUNT_UNDER_REVIEW`, nothing is locked) and approvals / sends of payouts already requested (auto-rejected, funds unlocked) until finance clears them: `POST /v1/admin/payout-accounts/:id/clear-flag` (`payout.approve`, step-up, audited). Both flags raise a finance alert.
- **Payouts in `MANUAL_REVIEW`** (a processed event with the wrong amount; funds stay locked): `POST /v1/admin/payouts/:id/resolve { "outcome": "PAID" | "RETURNED", "note" }` (`payout.approve`, step-up, audited; the approver and the requester cannot resolve). `PAID` posts the settlement entry exactly as a processed webhook would; `RETURNED` moves the locked amount back to AVAILABLE and marks the payout FAILED (`MANUAL_REVIEW_RETURNED`). The creator gets the usual paid / failed notification. `MANUAL_REVIEW` payouts count as pending in the finance summary.
- **Organization money routes** (payout account, payouts, subscription checkout / cancel / change under `/v1/orgs/:slug/...`) need `org.wallet.manage` **held in that organization** (granted to `org_owner` only). Platform-wide grants, `super_admin` included, do not satisfy it (`orgScopedOnly`); read routes still accept `org.manage`.
- **Payout account changes** email and notify the owner (a creator) or every `org_owner` (an organization), with the end of the 24 hour pause.
- **Sentry** never receives request bodies, cookies, headers or query strings (`dataCollection` off plus a `beforeSend` that drops them and filters account / pan / vpa / token / code keys in `extra` and `contexts`). Verify once with a test event in staging.
- Phase 3 must register the COURSE `SellableProvider` in **both** the API and the worker module: fulfilment after a webhook runs in the worker.

### Go-live checklist (growth)

- **Promotional consent (DPDP).** Every account is subscribed to promo email by default with one-click unsubscribe. Confirm with your lawyer whether India's DPDP Act requires explicit opt-in; if so set the platform setting `marketing_opt_in_required` to `true` (sends then go only to members with the `marketing_opt_in` preference on).
- **Resend sending domain.** Verify the sending domain in Resend (SPF and DKIM), publish a DMARC record (start with `p=none`, move to `quarantine`), and set `RESEND_FROM_ADDRESS` on that domain. Subscribe the Resend webhook (`delivered`, `opened`, `clicked`, `bounced`, `complained`) to `POST /v1/webhooks/resend`.
- **`API_BASE_URL`** must be the public URL of the API (unsubscribe links point at `<API_BASE_URL>/v1/unsubscribe`); it is required in production. Set `promo_send_per_second` to the rate your Resend plan allows.
- Campaigns above 10,000 recipients need a second admin, and `campaign.manage` is held only by `super_admin`: you need two super admins. The approver can be neither the creator nor the last editor, and the approval is for the exact subject, body and segment (a hash); a scheduled campaign re-checks it when it starts.
- Today's DAU / WAU / MAU live in Redis only until the 03:00 IST rollup stores them in `daily_metrics`; run Redis with persistence if a restart must not lose the current day.

### Go-live checklist (money)

Do not take real money until every box is ticked.

- [ ] **RazorpayX request and webhook shapes verified in test mode.** The RazorpayX client was written from the documentation and has only run against fakes. In test mode confirm: the fund account validation (penny drop) request and its `fund_account.validation.completed` webhook, including `results.account_status` and `registered_name`; the payout entity (`status`, `utr`, `failure_reason`, `reference_id`); finding a payout by `reference_id`; the `X-Payout-Idempotency` header returning the first payout on a repeat; and that `payout.processed` carries an `amount` equal to what was sent. Also confirm that `GET /payments`, `/settlements` and `/refunds/:id` (used by reconciliation) return the fields the client reads, and that `X-Refund-Idempotency` is honoured.
- [ ] **CA confirms the tax treatment**: GST on the platform fee (18%, fee treated as GST-inclusive), the GST credit notes issued on every refund (credit notes `SKC/yy-yy/nnnnnn`, invoices `SKL/yy-yy/nnnnnn`), SAC code **998439**, and the TDS rate under section 194-O for `tds_bps` (commonly 1%; 0 until confirmed).
- [ ] **CA confirms the rest of the tax model** (none of this is built yet):
  - **GST TCS under section 52 CGST Act**: as an e-commerce operator the platform collects 1% TCS on each seller's net taxable supplies (and files GSTR-8). Nothing computes, collects or reports it today.
  - **Rule 46 invoice content**: supplier GSTIN, place of supply from the buyer's state (the buyer's state is not collected; invoices fall back to the platform's state), and the **CGST + SGST** split (intra-state) or **IGST** (inter-state) instead of the single "GST (18%)" line. "TAX INVOICE" must not be printed until a GSTIN is set.
  - **Seller vs platform documents**: today one document bills the buyer the full price and taxes only the platform fee. The CA decides whether the platform fee invoice and the seller's own invoice / bill of supply must be two documents.
  - **194-O base**: TDS is currently computed on the payout amount. Section 194-O applies to the gross amount of sales credited or paid, whichever is earlier; confirm the base, not only the rate.
  - **Reconciliation settlement check is aggregate only**: it compares a day's settled gross with all-time clearing inflow, so it catches a failed settlement or a large over-settlement but not a per-settlement mismatch. Per-settlement matching (Razorpay settlement recon API) is deferred.
- [ ] Fill **`platform_legal_name`, `platform_address`, `platform_state_code` and `platform_gstin`** (settings above). Without them invoices print placeholders.
- [ ] Both webhooks configured with **different** secrets and the events listed above; send a test event to each and see it processed (`webhook_events.processedAt` set).
- [ ] Run one end-to-end purchase, refund, subscription and payout in test mode, then a manual reconciliation run for that day (expect OK).
- [ ] Redis is `noeviction`, a worker is running, `SENTRY_DSN` is set on both processes, and at least two people hold `finance_admin` (a payout cannot be approved by the person who requested it).
- [ ] Phase 3: the COURSE `SellableProvider` is registered in both the API and the worker before courses are sold.

## Scripts

| Script | What it does |
| --- | --- |
| `pnpm dev` / `pnpm build` / `pnpm start` / `pnpm start:worker` | Run, compile (`dist/`, plus `dist/release/` with the seed and permission sync), start. |
| `pnpm lint` | ESLint, including the module-boundary rules. |
| `pnpm typecheck` | `tsc --noEmit`. |
| `pnpm test` | Unit tests. `pnpm test:int` integration, `pnpm test:e2e` end-to-end (Docker required). On Windows add `--forceExit`. |
| `pnpm test:edge` | Playback gate (Cloudflare Worker) tests; run `pnpm --dir edge/playback-gate install` once first. |
| `pnpm db:migrate:new <name>` | Create a migration from schema changes. |
| `pnpm db:seed` | Idempotent seed (dev, via ts-node). |
| `pnpm db:sync-permissions` | Upsert permission keys declared in code (dev, via ts-node). |
| `pnpm openapi:export` | Regenerate `openapi.json`. Needs no database. Commit the result; CI fails if it is stale. |

## Courses

The `courses` module owns every course table (categories, courses, sections, lessons, enrolments, progress, quizzes, certificates, reviews, Q&A). It plugs into billing through the `COURSE` sellable (registered in both the API and the worker), the course refund rule and the media playback policy.

**Lifecycle.** `DRAFT -> IN_REVIEW -> PUBLISHED -> ARCHIVED`. An author submits a complete draft (`POST /v1/studio/courses/:id/submit`; `COURSE_NOT_PUBLISHABLE` lists what is missing, and the owner's `max_published_courses` is checked at submit and again at approval). Content is locked while a course is in review (`/withdraw` returns it to draft). A moderator (`course.review`) approves or rejects with a reason; a rejected course goes back to the queue when resubmitted. After the first approval the slug is locked and edits to a published course go live directly. Archiving is terminal: the course leaves the catalog and is not for sale, but learners who already enrolled keep access. Owners are a creator (USER) or an organization (ORG); `org_owner` and `org_instructor` author an org course, and course media for an ORG course must be uploaded with `orgId` (see Organization storage).

**Moderation.** Moderators can flag any published course (hidden from the catalog and closed to new sales; enrolled learners keep access) and unflag it, with a reason; every action is audited and the author is notified. A moderator cannot review or hide content on a course they author (`COURSE_REVIEW_SELF`). Reviews, questions and answers can be hidden and unhidden by moderators (`/v1/admin/{reviews,questions,answers}/:id/{hide,unhide}`).

**Markdown rendering rule for clients.** See "Rendering course Markdown" under Notes for the frontend: render with markdown-it `html: false` and the exported link validator (`createMarkdownRenderer()` / `isSafeLinkDestination` from `src/modules/courses/index.ts`).

**Playback.** Lesson videos are private HLS. The player asks `GET /v1/media/:id/playback` (enrolled learners, free-preview lessons and authors only; refunded learners lose access at once). The returned token lasts 10 minutes: refresh it by calling the route again before `expiresAt` and after any 401/403 from the edge gate.

**Signed-out previews.** `GET /v1/learn/lessons/:id` and `GET /v1/media/:id/playback` are optional-auth (`@OptionalAuth`): with no `Authorization` header a visitor may open a free-preview lesson (its article, video asset id and resource download link) and play its video, but only when the lesson belongs to a PUBLISHED, unflagged course. Anything else answers exactly what a signed-in non-enrolled user gets (403 `COURSE_NOT_ENROLLED` or 404 for lessons, 403 `FORBIDDEN` or 404 for media), never more detail. A request that does send a token is validated as always, so an expired token is still 401 (refresh and retry), never a quiet downgrade to visitor. The preview lesson answers `access: "PREVIEW"`, `canTrackProgress: false`; progress, completion and everything else under `/v1/learn` stay signed-in only. Playback tokens for visitors carry `u: "anonymous"` (not a user id; the edge gate only needs `u` to be a string, so it needs no change) and the `watermark` is the fixed text `Free preview`. Limits count per address, signed-out callers only: 60 lesson reads per minute and 60 playback tokens per hour (signed-in playback keeps its 120 per hour per user). Behind the web app's server, send `X-Skiller-Server` and `X-Skiller-Client-Ip` so the visitor's address is the one counted; a server call with the secret and no client IP (a build, a revalidation) is not limited.

**Organization seats.** An `org_learner` of an organization enrols free in that organization's courses (`POST /v1/courses/:slug/enrol`, source `ORG_SEAT`) without checkout. Removing the member (`org.member_removed`) or letting the learner grant expire (daily `courses.seats.sweep`) revokes only `ORG_SEAT` enrolments, never purchases.

**Certificates.** Issued when every required lesson is complete and every quiz passed (`course.completed` event, handled in the worker). If the learner's display name is still the one derived from their email, the certificate is created `PENDING_NAME` (no PDF, not verifiable) and the learner is notified; `POST /v1/me/certificates/:id/name { name }` confirms the name (sanitised, then immutable) and issues the PDF. Public verification: `GET /v1/certificates/:code` (rate limited). A certificate is revoked when the purchase is refunded or the organization seat ends.

**Refund rule.** A course order is refundable within 7 days of purchase and while less than 30% of the required lessons are completed. Refund removes the enrolment (progress is kept for analytics but hidden), hides the learner's review and revokes the certificate.

**Creator analytics.** `GET /v1/studio/courses/:id/analytics?from=YYYY-MM-DD&to=YYYY-MM-DD` (authors only). IST calendar days, inclusive, at most 366 days, default the last 30 days. Returns enrolments per day by source, revenue (`soldPaise`, `refundedPaise`, `netPaise`: the seller share actually posted to the ledger for this course's orders in the range, read through `BillingReports.sellerRevenueForItem`), completion rate (completed / active enrolments), rating (`avg` is null below 3 ratings) and, for owners whose `analytics_level` is `standard` or `advanced`, per-lesson drop-off and watch time in curriculum order. On `basic` those are omitted and `upgradeRequired` is `true`. Completion, drop-off and watch time describe the course as it stands (live enrolments only), not the range.

**Organization storage.** Course media for an ORG course counts against the organization's `storage_gb`, not the uploader's. The upload session takes an optional `orgId` (`POST /v1/media/uploads`); the caller must be `org_owner` or `org_instructor` there, and the purpose must be `course_lesson`, `course_resource`, `course_promo` or `thumbnail`. Usage = declared size of every non-FAILED asset with that `orgId` (pending uploads included), whichever author uploaded it. An ORG course accepts only assets uploaded for that organization, a USER course only personal ones (`MEDIA_NOT_USABLE` otherwise). Personal uploads keep counting against the uploader.

### Hand-written database objects (`prisma migrate dev` must never drop or recreate these)

Prisma cannot express them, so it proposes `DROP INDEX` / `ALTER` for them in every `migrate dev`. Delete those statements from the generated SQL, or the migration silently removes a uniqueness rule or an index the queries depend on. `scripts/check-schema-drift.mjs` (filter in `check-schema-drift-lib.mjs`, tested by `pnpm test:scripts`) ignores only those exact statements and the exact `ratingShown` ALTER COLUMN clauses, and fails the build on any other drift, including a real change in the same `ALTER TABLE`.

- `profiles_handle_pattern_idx`, `users_email_pattern_idx`: `text_pattern_ops` prefix-search indexes.
- `user_roles_userId_roleId_orgId_key`, `ledger_accounts_owner_kind_key`: unique indexes `NULLS NOT DISTINCT` (a platform-wide grant / platform account has a NULL owner and must still be unique).
- Partial unique indexes: `subscriptions_one_free_active_key`, `coupon_redemptions_live_user_key`, `refunds_order_live_key`, `payout_accounts_owner_live_key`, `certificates_live_key`.
- Search: extension `pg_trgm`; `courses_search_vector_idx` (GIN on `searchVector`, `fastupdate = off`), `courses_title_trgm_idx` (GIN trigram on `title`).
- Reels: `reels."searchVector"` (tsvector, `simple`: caption A, hashtags B) is set by the `reels_search_vector_trg` trigger (function `reels_search_vector_update()`), with `reels_search_vector_idx` (GIN, `fastupdate = off`) and `reels_caption_trgm_idx` (GIN trigram on `caption`, `fastupdate = off`); keep the three out of every `migrate dev` DROP/CREATE. `reels_hashtags_idx` (GIN on `hashtags`) and `reels_status_publishedAt_id_idx` are plain Prisma indexes.
- Gigs: `gigs."searchVector"` (tsvector, `simple`: title A, tags B, description C) is set by the `gigs_search_vector_trg` trigger (function `gigs_search_vector_update()`); partial indexes on ACTIVE gigs `gigs_active_search_idx` (GIN, `fastupdate = off`), `gigs_active_title_trgm_idx` (GIN trigram on `title`), `gigs_active_newest_idx`, `gigs_active_price_idx`; keep all four out of every `migrate dev` DROP/CREATE.
- Catalog: partial indexes `courses_pub_popular_idx`, `courses_pub_newest_idx`, `courses_pub_rating_idx` (published, unflagged courses), `enrolments_created_active_idx` (active enrolments by `createdAt`), and the stored generated column `courses."ratingShown"` (drop the `ALTER COLUMN "ratingShown"` Prisma proposes).

## Reels

Short vertical videos (at most `reel_max_seconds`, default 90) posted by creators. Reels are public; every signed-in member can like, save, share, comment, report and follow. Code: `src/modules/reels`.

**Lifecycle.** `POST /v1/reels { mediaAssetId, caption, linkedCourseId?, commentsEnabled? }` takes the creator's own `reel` upload (READY or still processing) and reserves the video for the reel in the same transaction, so the hourly orphan cleanup never takes it. Status: `PROCESSING` (waiting for the video; `media.ready` publishes it, `media.failed` moves it to `FAILED` and releases the video) -> `PUBLISHED`; `LIMIT_REACHED` (video ready, but no posting slot is left today, or the creator is under a posting ban: `failureReason` `POSTING_RESTRICTED`, notification `reel.restricted`) waits for `POST /v1/reels/:id/publish`; moderation moves a reel to `HIDDEN` (auto-hide, reversible) or `REMOVED`; the creator can `DELETE` it (`DELETED`, soft). Only the creator sees a reel that is not `PUBLISHED`, with its status. A reel may link one PUBLISHED course its creator authors (a "View course" card; a course that is later unpublished or flagged disappears from the card).

**Posting limit.** The plan's `reels_per_day` counts publish events (`publishedAt` inside the creator's IST day, deleted reels included, so delete-and-repost gains nothing), checked under a per-creator advisory lock, so parallel publishes and parallel `media.ready` events never exceed it. A reel over the limit becomes `LIMIT_REACHED` and the creator is told; `POST /v1/reels/:id/publish` answers `403 ENTITLEMENT_LIMIT_REACHED` until IST midnight (or an upgrade). `POST /v1/reels` and `.../publish` answer `403 POSTING_RESTRICTED` (`details.until`) during a posting ban, and a video that finishes processing during a ban is parked (above) rather than published.

**Views.** `POST /v1/reels/:id/views { watchedSec }` is a public beacon. It counts once the viewer has watched 3 s, at most once per viewer per reel per IST day, where the viewer is the signed-in user, else the `skiller_did` device cookie (httpOnly, one year, issued when missing), else address + browser. Watched seconds are capped at the video's length, and every later beacon adds the seconds watched beyond the viewer's best so far that IST day (kept in Redis for 25 h; a seek back adds nothing), so 3 s, then 10 s, then 30 s is 30 s of watch time and one view. The creator's own views and views of non-PUBLISHED reels never count; anonymous beacons are capped at 300 an hour per address (replays included). Counts go to a Redis hash and are written to Postgres every minute by the `reels.views.flush` job (atomic `RENAME`; each batch is applied exactly once and none is lost if a run dies) into `reels.viewCount` / `watchSecTotal` and the per-IST-day `reel_view_daily` rows (`views`, `watchSec`, `uniqueViewers` from a HyperLogLog so approximate, `linkClicks`). Likes, comments, saves and shares are exact counters updated in the same transaction as the row. Signed-in viewers also get `reel_seen` rows, which push seen reels down in feeds.

**Link clicks.** `POST /v1/reels/:id/link-click` (public beacon, body `{}`) records a click on the "View course" card with the same viewer rules as views (once per viewer per reel per IST day; the creator's own clicks and reels without a link do not count). The same job flushes it into `reel_view_daily."linkClicks"`.

**Feeds.** `GET /v1/feed/following` (reels of followed creators, newest first) and `GET /v1/feed/for-you`. Both exclude non-PUBLISHED reels, blocked users (both ways) and creators the viewer muted, and use signed opaque cursors. For you ranks once per scrolling session. A signed-in viewer has ONE Redis key (`foryou:u:<userId>`, at most 300 ids, 30 minutes, extended while they scroll); a fresh first page overwrites it, and every cursor carries the list's generation, so a cursor from before an overwrite, an expiry or the shared list being rebuilt starts a fresh ranking and says so (`refreshed`). New reels and changing counts never reorder, insert or repeat within a scroll. Signed-out visitors read the shared global ranking (cached 5 minutes) and store nothing per visitor. Candidates are the union of the newest 300 and the 300 most engaging reels of the last 7 days (the 30-day fill below 100 stays). Reels and comments of suspended or deleted accounts are out of every public read (`ReelVisibility`, status from the 60 s `UserStatusCache`) and return when the account is active again.

**Ranking (explainable, no ML).** Candidates are reels from the last 7 days, topped up with the best of the last 30 days.

```
score = recency x (0.05 + engagement) x (1 + interest) x (0.2 if the viewer has already seen the reel)
recency    = 0.5 ^ (age in hours / 24)
engagement = (likes + 2 comments + 3 saves + 2 shares) / max(views, 20)
interest   = the viewer's normalised weights for the reel's hashtags and its course's category, capped at 1
```

The 0.05 engagement floor keeps a brand-new reel nobody has reacted to from scoring 0 (without it every new reel would tie at zero and never surface); the 20-view minimum denominator keeps one early like from outranking everything. Best first; ties go to the newer reel, then the higher id; at most 2 reels per creator in each block of a page. Interest weights (`user_interests`, keys `tag:<hashtag>` / `cat:<categoryId>`) grow with engagement (like +1, save +2, comment +1.5, share +2, watching at least half +0.5) and decay 2 % a day, applied lazily when read or updated (so there is no decay job).

**Hashtags and search.** Hashtags are parsed from the caption (lower-case, at most 10) and `hashtags.reelCount` follows PUBLISHED reels in the same transaction as the status change. `GET /v1/hashtags/:tag/reels` (top / recent), `GET /v1/hashtags/trending` (the 20 tags whose use in the last 24 h grew most over the 24 h before; hourly job `reels.hashtags.trending` into Redis) and `GET /v1/reels/search` (a `simple` tsvector plus trigram on the caption, like course search).

**Notifications.** Likes and comments on a reel reach its creator at most once per reel per 10 minutes (a Redis key per reel and creator); replies reach the commenter. Likes, comments and replies about a reel or comment that moderation took down, or about a member the user blocked, are filtered out at read time: `GET /v1/notifications/unread-count` counts only what the list shows, and pages are filled past hidden rows (the cursor is the last shown row).

**Creator analytics.** `GET /v1/studio/reels/analytics?from=YYYY-MM-DD&to=YYYY-MM-DD` (the caller's reels) and `GET /v1/studio/reels/:id/analytics` (owner only; 404 otherwise). IST calendar days, inclusive, at most 366 days, default the last 30. `totals`: `views`, `uniqueViewers` (approximate: each reel's per-day HyperLogLog count, summed, so someone who watches on two days counts twice), `watchSec`, `avgWatchPct` (`watchSec` / (views x video length), 0-100), `linkClicks`, `newFollowers` (new followers of the creator in the range; **not attributed to a reel**, on the per-reel endpoint too, marked `newFollowersScope: "creator"`). `live` has the current likes, comments, saves and shares (on the account endpoint: PUBLISHED reels only). Views, watch time and clicks lag the live counters by up to a minute (the flush). Owners whose `analytics_level` is `standard` or `advanced` also get `daily` (one point per IST day: views, watchSec, linkClicks) and, on the account endpoint, `topReels` (up to 10 by views); on `basic` those are omitted and `upgradeRequired` is `true`.

**Settings.** `reel_max_seconds` (default 90) and `report_autohide_threshold` (default 5), both in the platform settings table above. Phase 4 adds no other setting.

**Hand-written database objects.** None were added after the feed task by Phases 5-6 beyond the gig search objects listed under Courses (`daily_metrics` is a plain table with a primary key); for reels: see the list under Courses (the `reels_search_vector_trg` trigger with `reels_search_vector_idx` and `reels_caption_trgm_idx`). `reel_view_daily."linkClicks"` is a plain column.

## Gigs

Gig listings (creators sell, display-only prices, payments happen off-platform) live in `src/modules/gigs`. **Search.** `GET /v1/gigs?q=&category=&minPrice=&maxPrice=&sort=` (public, 300 reads a minute per IP) searches live gigs only: `q` is full-text over title (A), tags (B) and description (C) in the `simple` configuration, with fuzzy title matching when nothing matches as written; `category` is a course category slug; prices filter the starting price (lowest package, paise, kept in `gigs."startingPricePaise"` by the studio writes); `sort` is `relevance` (newest without `q`), `newest`, `price_asc`, `price_desc`. Pages use signed keyset cursors bound to the query (a cursor from another query or list, or a tampered one, is `400 BAD_CURSOR`). Seller visibility (suspended or deleted account, blocks either way) is applied through `GigVisibility` after the query and the page is refilled from the same keyset, so hidden sellers never leak and never shorten a page unless the matches run out.

**Moderation.** Gigs are a report target (`GIG`): a live gig can be reported, `report_autohide_threshold` distinct reporters move it to `HIDDEN` (off every public surface, still the seller's, still counted against `max_active_gigs`); dismissed brings it back to `ACTIVE`, upheld makes it `REMOVED` plus a strike. **Reel links.** `POST/PATCH /v1/reels` accept `linkedGigId` (a live gig of the reel's creator; `422 GIG_NOT_LINKABLE`), mutually exclusive with `linkedCourseId` (`422 REEL_LINK_CONFLICT`). Reels show `gig` (id, slug, title, startingPricePaise, cover) only while the gig is ACTIVE (and the viewer may see the seller); link clicks on a gig card are counted like course card clicks.

## Messaging

One-to-one text conversations (`src/modules/messaging`): `POST /v1/conversations { recipientHandle, gigId?, message }` gets or creates the pair's conversation (201 new, 200 existing), `GET /v1/conversations`, `GET /v1/conversations/:id/messages` (keyset), `POST .../messages`, `POST .../read`, `GET /v1/conversations/unread-count`. Limits: 60 messages an hour and 20 new people a day per member. A member chooses who may start a conversation with `allowMessagesFrom` (`EVERYONE` default, `FOLLOWING`, `NONE`) on their profile settings; blocks stop messaging both ways and a refusal is always the same `MESSAGING_NOT_ALLOWED` (it never says why). A gig inquiry (`gigId`) bypasses `allowMessagesFrom` only; blocks, suspension and restrictions still apply. Messages can be reported (`GIG_MESSAGE`). A conversation's `gig` card is shown only while the gig is ACTIVE and its seller is an active account the viewer has no block with (the same rule as gig search); otherwise it is `null` and the conversation works as before. `allowMessagesFrom` is private: only `/v1/me` and `PATCH /v1/me/profile` return it, never the public profile. Gig pages and the inquiry view carry `paymentNotice`: payments happen outside Skiller and are not protected.

**Real time.** `GET /v1/conversations/stream` is Server-Sent Events backed by Redis pub/sub. It needs the access token in an `Authorization` header, so the browser's `EventSource` cannot be used: the client must use a `fetch`-based SSE reader (no token in the URL, by design). Clients should also poll `unread-count` / the list as a fallback.

## Promo campaigns

Admins (permission `campaign.manage`, held by `super_admin`; every change needs a step-up) compose promotional email in `src/modules/growth`: `POST /v1/admin/campaigns { name, subject, bodyMarkdown, segment }`, then `preview`, `test-send`, `approve`, `send { scheduledAt? }`, `pause`, `resume`, `cancel` under `/v1/admin/campaigns/:id/`, `GET /v1/admin/campaigns[/:id]` for the list and stats. The subject is plain text on one line (150 characters); the body is Markdown checked by `assertSafeMarkdown` and rendered in the mail template, which always appends the unsubscribe footer, so no text can remove it. The segment combines (AND) any of `roles`, `plan` (`free` also matches members without a paid subscription), `interests` (`tag:<hashtag>`, `cat:<categoryId>`), `lastActive` (`{ withinDays }` or `{ inactiveDays }`) and `hasPurchased`; each module that owns the data exports a `SegmentProvider` (rbac, billing, reels, identity) and growth walks the active members by id in pages of 1,000, so it never reads another module's tables and never holds the audience in memory. **Preview** returns only `{ audience, requiresApproval }`; **test send** goes to the acting admin's own address only. An audience above 10,000 needs `approve` by a different admin (`CAMPAIGN_SELF_APPROVAL` otherwise) before `send` (`CAMPAIGN_APPROVAL_REQUIRED`); any edit withdraws the approval. The approver must be neither the creator nor the admin who last edited the draft (`CAMPAIGN_SELF_APPROVAL`), and the approval holds only for the content it was given for (a SHA-256 of subject, body and segment, checked again by `send` and when a scheduled campaign starts).

**Sending.** Promotional mail has its own queue, `mail-promo`, with its own Worker and a BullMQ rate limit (`promo_send_per_second`, default 8 a second), so a campaign can never delay an OTP or a receipt (those stay on `mail`). The worker tick (every 30 s) starts due campaigns by writing one `campaign_recipients` row per member (idempotent, under an advisory lock). It then claims batches of up to 100 (`PENDING` to `SENDING` with `sendingAt`, one statement, `FOR UPDATE SKIP LOCKED`) and queues `{campaignId, userId}` only while fewer than 500 promo jobs wait (backpressure: Redis stays small however big the audience), at most 30 batches per tick per campaign. A recipient is claimed once: if the sender dies between claim and queueing, the row stays `SENDING` and after 24 hours becomes `UNKNOWN` (counted in `stats.unknown`, never sent), so at-most-once beats a duplicate. The promo worker re-checks everything when it sends: the campaign must be `SENDING` (paused: the member goes back to `PENDING` for the resume; cancelled: skipped as `cancelled`), then inactive account (`account_inactive`), suppressed address (`suppressed`), promo preference off (`unsubscribed`) or, with `marketing_opt_in_required`, no opt-in (`marketing_opt_in_required`) are `SKIPPED` with that reason; otherwise it renders and calls Resend with the idempotency key `campaign-<id>-<userId>` and marks the row `SENT` (with the Resend id) afterwards. The campaign text is read once per campaign by the worker (small in-process cache), never stored in a job. A 429 or 5xx is retried for about 10 minutes (8 attempts); a job that gives up (or a permanent 4xx) marks the row `FAILED` (`resend_422`, `send_failed`) and counts it in `stats.failed`; more than 5% of the tried mails failing or lost (20 tried, or at the end of a small campaign) alerts every super admin (`campaign.alert` notification and Sentry). The campaign is `SENT` only when no recipient is `PENDING` or `SENDING`. Resend webhook events (delivered, opened, clicked, bounced, complained) are matched by Resend id to the recipient and counted once per recipient in `campaigns.stats`.

**Unsubscribe.** Every promotional mail carries `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` and a footer link, both to `<API_BASE_URL>/v1/unsubscribe?t=<token>` (public). The token is an HMAC (key derived from `JWT_SECRET`, context `unsubscribe`) over the member id and category, no expiry; a forged or damaged one is `400 UNSUBSCRIBE_TOKEN_INVALID` (an HTML page for people, JSON for the one-click call). `GET` returns a small self-contained HTML page with an Unsubscribe button and changes nothing, so a mail scanner or link preview cannot unsubscribe anyone; the button `POST`s back to the same link and gets a confirmation page. A mailbox provider's one-click `POST` (body `List-Unsubscribe=One-Click`) gets `200 { unsubscribed: true, category }`. Either way the `promo` email preference goes off and an `email_suppressions` row (reason `unsubscribed`; a bounce already there is kept) is written, which every promotional send honours. Limits follow the credential: a validly signed link is limited per link (10 unsubscribes and 30 page views a minute), never per IP (providers send a campaign's one-click calls from a few addresses); links we did not sign are limited to 20 a minute per IP. Switching the `promo` preference back on (`PUT /v1/me/notification-preferences`) lifts only that suppression. `promo` is on by default; `marketing_opt_in` is off by default.

## Analytics

Admin dashboards (`src/modules/analytics`, permission `analytics.view`, held by `super_admin` and `finance_admin`) read only the `daily_metrics(day, key, value)` table, one row per IST day and key. Each module exports a `MetricsProvider` returning the numbers from its own tables (identity: signups; rbac: new creators; billing: orders, GMV, platform revenue from the ledger, refunds, payouts, active paid subscribers, first sales; courses: enrolments, completions, certificates, first course; reels: posted, views, comments; gigs: published, active, first gig; messaging: gig inquiries (new conversations from a gig), messages; growth: campaign sends/opens/clicks; moderation: reports opened/upheld). A worker job at **03:00 IST** (`analytics.rollup`, cron in `Asia/Kolkata`) rolls up yesterday; it is an upsert, so re-running a day overwrites it. `POST /v1/admin/analytics/rebuild { from, to }` (step-up, audited, past days only, at most 31) queues the same job for a range. Levels (`active_paid_subscribers`, `gigs_active`) are what they were when the rollup ran and are never written into an older day by a rebuild.

**Active members** are counted by `AccessGuard`: every authenticated request does a fire-and-forget `PFADD` into a Redis HyperLogLog for the IST day (`activity:hll:YYYY-MM-DD`, TTL 62 days, so a 30-day window still has every set for a rebuild 31 days back); it never fails or waits on a request and stores no per-user list. The nightly job stores `dau` (PFCOUNT) and `wau` / `mau` (PFMERGE of the last 7 / 30 days). These are **approximate** (about 0.8% standard error). `wau` / `mau` are written only when no set of their window is lost (expired, or missing for a day that was rolled up before); otherwise the stored value stays as it was, and a rebuild of a day whose own set is gone leaves all three alone.

Endpoints (`?from&to` are IST days, default the last 30, at most 731): `GET /v1/admin/analytics/overview`, `/series?keys=a,b`, `/funnel` (signup, creator, first course or gig, first sale: counts of events in the range, not a cohort, no member data), `/export?keys=` (CSV attachment; money columns are paise, text cells are formula-safe). Money is a decimal string of paise; counts are numbers; `dataThrough` is the newest rolled-up day (a day not yet rolled up reads 0).

## Moderation

The `moderation` module owns reports, strikes, posting restrictions, blocks and mutes; content stays with its owner, which registers a `ModerationTarget` (hide / remove / restore) with `ModerationTargetRegistry` (reels and reel comments in the reels module, course reviews and Q&A in courses). `POST /v1/reports` (20 an hour, one per member per item); `report_autohide_threshold` distinct open reporters hide the item until a moderator decides (`GET /v1/admin/moderation/reports`, `POST /v1/admin/moderation/targets/:type/:id/uphold|dismiss`, permission `moderation.review`, audited, never on your own content or courses). Upheld = content removed + one strike (90 days); 3 active strikes bar posting reels and comments for 7 days (`403 POSTING_RESTRICTED`, `details.until`; it also covers editing a reel's caption or course link and editing a comment). Deleting reported content does not escape this: a deleted reel or comment can still be upheld (strike recorded, content stays deleted), and a reel with open reports keeps its video attached until the decision (upheld: purged at once, dismissed: normal 24 h cleanup). An upheld reel removal deletes its HLS and poster objects immediately (`MediaPurger`, after the decision commits; the hourly cleanup is the fallback). Blocks are symmetric in effect and end follows; mutes only hide a creator from the muter's feeds, hashtag pages and search. A reel that finishes processing while its creator is banned is parked (`LIMIT_REACHED`, `POSTING_RESTRICTED`) and can be published again once the ban ends. Every reel read path goes through `ReelVisibility.filterVisible`, fed by one per-viewer lookup cached 60 s in Redis (`rel:{user}:{epoch}`, epoch bumped on every block / mute change).

## API contract

`openapi.json` at the repo root is the contract for frontend client generation (OpenAPI 3, all paths under `/v1`). Every operation documents the shared `ErrorResponse` (`{ error: { code, message, details }, requestId }`) as its `default` response, and 401 where authentication is required. Swagger UI is served at `/v1/docs` when `NODE_ENV` is not `production`.

## Architecture rules

- Feature code lives in `src/modules/<name>`; shared infrastructure in `src/common`.
- A module may import `src/common/**`, its own files, and another module **only through that module's `index.ts`** (`import { AccountService } from "../identity"`). `src/common` never imports a module. `pnpm lint` enforces both (`eslint.config.mjs`).
- A module reads and writes only its own tables; cross-module work goes through an exported service or an outbox event (handlers must be idempotent).

## Release steps

Images: `docker build -t skiller-api .` and `docker build -f Dockerfile.worker -t skiller-worker .` (CI builds both without pushing).

1. **Migrate and sync permissions** with the new API image, before starting new containers:
   ```bash
   docker run --rm --env-file .env skiller-api npm run release
   # = prisma migrate deploy && node dist/release/scripts/sync-permissions.js
   ```
   First deploy of an environment: use `npm run release:seed` instead (migrate, then `node dist/release/prisma/seed.js`: permissions, system roles, super admin, default flags). Both are idempotent. The compiled scripts mean production needs no `ts-node`.
2. Roll out the API (`CMD node dist/main.js`, port 4000) and the worker (`CMD node dist/worker.js`).
3. Check `GET /v1/health` (liveness) and `GET /v1/ready` (database and Redis).
4. If the Cloudflare edge gate changed: `pnpm --dir edge/playback-gate deploy`.

Orphaned permissions (keys in the database no longer declared in code) are reported by the sync, never deleted.

## Operations notes

- **Redis must run with `maxmemory-policy noeviction`.** Redis holds security state that must not be silently dropped: `sessions:revoked:{sid}` (revoked-session markers that block still-valid access tokens), `stepup:{sid}`, rate-limit windows and the BullMQ queues. An evicting policy (e.g. `allkeys-lru`) could re-enable a revoked access token.
- **`TRUST_PROXY`** = number of reverse-proxy hops in front of the API (0 = none). Per-IP rate limits and stored session/OTP IPs use `req.ip`; set this to the real hop count in production (e.g. 1 behind a single load balancer or CDN).
- **Logging**: Pino, JSON in production and pretty in development. `req.headers.authorization`, `req.headers.cookie`, `res.headers["set-cookie"]` and any `code`, `token`, `refreshToken`, `password` field one level deep are redacted. Every request log carries `requestId` (also returned as the `x-request-id` header and in error bodies).
- **Sentry**: set `SENTRY_DSN` on both API and worker. Client errors (status < 500) are never reported; a worker job that has used all its attempts is reported.
- **Queues** (one BullMQ Worker each, because BullMQ cannot filter by job name): `outbox` (relay + event dispatch), `mail` (transactional: OTP, receipts, invites), `mail-promo` (campaign mail only; rate limited by `promo_send_per_second`), `maintenance` (media cleanup, order expiry, idempotency cleanup, subscription grace expiry, hold release, invoice sweep, refund and payout re-drive, nightly reconciliation), `media-transcode` (concurrency 1: ffmpeg saturates the machine, scale by running more worker processes), `media-light` (images + files, concurrency 4), `billing` (Razorpay/RazorpayX webhook processing; same retry schedule as `outbox`, a failed job is kept for replay).
- **Outbox delivery** retries a failing event 15 times (1 s doubling, capped at 30 min, about 2.4 h). A still-failing event gets `outbox_events.deadAt` + `lastError`, is reported to Sentry, and is listed by `GET /v1/admin/outbox/dead` (`audit.view`). The failed BullMQ job is kept in Redis (queue `outbox`, `removeOnFail: false`); once the cause is fixed, replay it (for example `queue.retryJobs({ state: "failed" })` on the `outbox` queue) and clear `deadAt` on its row. Handlers are idempotent, so replays are safe.

## Notes for the frontend

- **Resumable uploads**: multipart part URLs are valid for 1 hour. If a part URL expires (or the page reloads), call `POST /v1/media/uploads/:id/parts` with `{ partNumbers: [..] }` to get fresh URLs for those parts (owner only, while the upload is still pending, 60 requests per hour), upload them, then `complete`.
- **Playback tokens expire after 10 minutes.** `GET /v1/media/:id/playback` returns a `manifestUrl` whose token is valid for 10 minutes (`expiresAt`). The player must call this route again and reload the manifest before expiry (and after a 401/403 from the edge gate); do not cache the URL longer than that. Signed-out preview playback uses the same route and the same 10-minute rule.
- Access tokens last 15 minutes; refresh by `POST /v1/auth/refresh` (httpOnly cookie `skiller_rt`, path `/v1/auth`, so send requests with credentials).
- Sensitive admin actions need a step-up (`/v1/auth/step-up/request` + `/verify`), valid for 5 minutes per session.
- Lists use cursor pagination: `?cursor=&limit=` and return `{ items, nextCursor }`.
- **Rendering course Markdown** (lesson articles, course descriptions): the API stores Markdown exactly as sent and rejects raw HTML and unsafe links with `422 MARKDOWN_UNSAFE` (`details.issues: [{ line, kind: "html" | "link", value }]`). Allowed link and image destinations: http, https, mailto, tel or relative. Clients must still render with markdown-it using `html: false` and the same link rule: `const md = new MarkdownIt({ html: false, linkify: false }); md.validateLink = (url) => !/^([a-z][a-z0-9+.-]*):/i.test(url) || /^(https?|mailto|tel):/i.test(url);`. The reference configuration is exported as `createMarkdownRenderer()` from `src/modules/courses/index.ts`.
