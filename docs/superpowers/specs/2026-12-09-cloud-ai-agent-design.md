# Freelancer Ledger — Cloud AI Agent (Option B) Design

Date: 2026-12-09. Status: DRAFT PLAN — no implementation starts until the
user approves this design and the hosting choice (see Open decisions).
This document supersedes the "cloud sync out of scope" non-goal in
`2026-12-09-google-play-readiness-design.md` for the agent scope only; the
local-first financial core and the Google Play readiness work remain valid.

## User decision (2026-12-09)

Adopt a **Cloud AI Agent running 24/7 server-side**, independent of the
Android app being open or the phone being online. The agent must support
scheduled tasks, monitoring, a task queue with background workers, durable
resumable task state, push notifications on completion/approval requests,
per-user encrypted AI API keys (BYOK), OAuth for external apps, a
policy engine gating sensitive operations, stop/cancel, and a full audit
log — without relying on Android background execution for continuity.

## Verified current state (important discrepancy)

Requirement 11 says "preserve the existing Supabase Auth, RLS and local
Recovery data". **None of Supabase Auth / RLS / a recovery vault exists in
this app today** [VERIFIED-SOURCE 2026-12-09]:

- `www/` makes no network calls (build-check forbids `http(s)://` in JS);
  no `supabase/` directory, no server code, no fetch call sites.
- All data is `localStorage["fc1"]` normalized by `norm()` (`www/js/state.js`),
  with corrupt-raw preservation to `fc1.bak` and `backupCurrent()` before
  import. That local recovery *behaviour* is what must be preserved.
- Memory record also states: no server, no accounts, no secrets, offline-first.

So Auth + RLS + the cloud data plane are **net-new** (the patterns are
proven in the sibling `hidden-tasks` project — Supabase Auth, RLS,
AES-GCM/PBKDF2 encrypted backups — and are reused as *patterns*, not code).
The plan schedules them explicitly (Phases 0–1) instead of assuming them.

## Architecture (recommended stack)

```
Android app (local-first, unchanged core)
  |  foreground-only sync (opt-in cloud link): push mutations with
  |  client UUID idempotency keys, pull changelist by server_seq
  v
Supabase project
  - Postgres: financial mirror tables, agent_tasks, approvals,
    provider_keys (encrypted), audit_logs (append-only), push_tokens,
    schedules, sync_mutations — ALL with RLS (user_id = auth.uid())
  - Auth: email magic link / Google; OAuth 2.1 server for external apps
    (consent UI we build; PKCE; scopes)
  - pgmq queue `agent_tasks_queue` + pg_cron (every minute) -> pg_net
    POST -> Edge Function `agent-worker` (claim batch, lease+heartbeat)
  - Edge Functions: sync API, keys vault API, tasks API, approvals API,
    notify (FCM + email fallback)
        |
        v  worker decrypts BYOK key in memory only
  AI providers (OpenAI-compatible adapter first; Anthropic second)
  Tools (server-side, RLS-scoped): read/draft financial tools first;
  sensitive tools gated by Policy Engine + human approval
        |
        v
  FCM push (task done / approval needed) + email fallback
```

Verified building blocks [VERIFIED-WEB/Context7 2026-12-09]:
pgmq `create/read(queue, visibility_timeout, qty)` with re-delivery after
visibility timeout; pg_cron + pg_net every-minute Edge Function invocation
is Supabase's documented pattern; Edge Runtime constants 256MB / 400s
wall-clock (self-hosted constants — re-verify hosted limits in Phase 0);
Supabase Auth provides an OAuth 2.1 server (included even on Free) where
we build the consent UI and call approve/deny; RLS requires
`FORCE ROW LEVEL SECURITY`, `WITH CHECK` for writes, indexed tenant
columns, and care with `SECURITY DEFINER` (owner bypass).

## Why this stack

- **Continuity lives in Postgres**, not on the phone: queue messages,
  task rows, checkpoints and audit are durable server-side. A dead
  worker loses only its lease; visibility timeout re-delivers the task.
- **One platform** for DB + Auth + RLS + queue + cron + functions keeps
  the free/cheap tier coherent and avoids stitching three vendors.
- **Exit ramps are designed in**: the worker is a thin consumer of pgmq
  + Postgres tables; Phase 4 can extract the same worker contract to a
  Fly.io machine ($2.19/mo at 256MB) if long-running agent loops outgrow
  Edge limits, without changing the task schema.

## Alternatives considered

| Option | Cost shape (verified 2026-12-09) | Trade-off |
|---|---|---|
| **A. Supabase + pgmq + Edge worker (RECOMMENDED)** | Free $0 (500MB DB, 50k MAU, 500k Edge invocations) but projects **pause after 1 week inactivity**; Pro $25/mo never pauses, 8GB disk, daily backups | Pause risk on Free breaks 24/7 unless cron writes count as activity [ASSUMPTION — Phase 0 must verify]. Pro removes the risk. |
| B. Cloudflare Workers + Queues | Free: 100k req/day, 10ms CPU/invocation, Queues 10k ops/day, 24h retention. Paid $5/mo min: 10M req, 1M queue ops included | Cheapest at scale, but Auth/RLS/Postgres must be added (Neon/Supabase) anyway; 24h free queue retention is too short for durable tasks. |
| C. Fly.io always-on worker + managed Postgres | Machine shared-cpu-1x 256MB $2.19/mo; Managed Postgres Developer $4/mo (pauses after 15min idle); Free plan includes $5/mo usage with card | Best for long/streaming agent loops; more ops (Docker, secrets, deploys) than serverless. Design keeps this as Phase-4 extraction path. |
| D. Managed queue (QStash/Inngest) | QStash Free: 1,000 msgs/day, 10 schedules, 15min responses. PAYG $1/100k msgs | Fastest to build; a 1-minute schedule alone burns 1,440 msgs/day > free tier. Per-message pricing grows with retries. |

## Data & sync design

- Cloud mirror tables mirror the existing entities (clients, projects,
  documents, payments, settings subset, profile) with
  `id` (client-generated UUID), `user_id`, `server_seq` (monotonic
  changelist), `updated_at`, `deleted_at` tombstones.
- Money rule inherited unchanged: payment FX snapshots
  (`convertedMinor`, `fxRateToBase`) are **immutable** — agent tools may
  read them, never rewrite them.
- Push: mutations carry `mutation_id` (UUID, unique per user) stored in a
  `sync_mutations` ledger; replays are no-ops. Pull: `server_seq > cursor`
  batches applied through the existing `norm()`-equivalent validation on
  the client; corrupt payloads are preserved locally (`fc1.bak` behaviour
  must survive — sync never overwrites unparseable local data silently).
- Conflicts: per-entity last-writer-wins by `(updated_at, server_seq)`
  with tombstone precedence; divergences surface in an in-app sync log.
  (Full CRDT/OT is over-engineering for a single-user ledger.)

## Task system design (requirements 2, 3, 4, 6, 10)

- `agent_tasks`: type, payload JSONB, status
  (`queued|running|waiting_approval|paused|cancelling|succeeded|failed|cancelled|dead_letter`),
  priority, `scheduled_at`, `idempotency_key` (unique per user),
  attempts/max_attempts, lease holder + fencing version, checkpoint JSONB
  (completed step ids + intermediate results), result/error JSONB.
- Lifecycle: enqueue (API/schedule) → pgmq message → worker claims with
  visibility-timeout lease → heartbeat extends lease per step → checkpoint
  after every tool step → done, or lease expiry → redelivery (resume
  skips checkpointed idempotent steps) → after max_attempts → dead_letter
  + audit + notification.
- Stop/cancel: user sets cancel flag; worker checks it at every step
  boundary and before every write; fencing version prevents a zombie
  worker (lease expired, task re-claimed) from writing stale results —
  writes are conditional on `version = claimed_version`.
- Schedules: `agent_schedules` rows materialized into tasks by pg_cron;
  each materialization uses a deterministic idempotency key
  (`schedule_id + slot_time`) so a double-fired cron cannot double-run.

## Policy Engine & approvals (requirements 5, 9, 10)

- Tool risk classes: `read` (auto), `draft` (auto, audited; creates
  drafts only), `sensitive` (send invoice/reminder, delete/archive,
  bulk export, change prices, any payment-affecting write) → approval.
- Default policy: sensitive denied without approval; approvals expire
  (default 72h, configurable); approval binds to the exact tool-call
  payload hash — editing the payload re-triggers approval.
- Budgets: per-user daily token/cost caps, per-task caps; exceeding a cap
  pauses the task into `waiting_approval` (never silently continues).
- Data-egress rules: client PII leaves to the model only for task types
  that declare it; notes/free-text from clients are passed as *data* with
  instruction hierarchy (system > policy > user > tool output) and are
  redaction-scanned in step logs.
- Audit: append-only `audit_logs` (actor user/agent/system/oauth-client,
  action, entity, payload hash, decision, device/IP, timestamp). No
  UPDATE/DELETE grants for app roles; exports are themselves audited.

## Keys & OAuth (requirements 7, 8)

- BYOK storage: per-record AES-GCM (random salt+nonce per key row),
  ciphertext in Postgres, master key only in Edge Function secrets
  (env), key-version column for rotation. APIs return masked hint
  (provider + last 4) only; plaintext exists only in worker memory
  during a provider call and is never logged (canary-tested).
- OAuth for external apps: Supabase Auth OAuth 2.1 server + our consent
  page; scopes split privileges, e.g. `finance.read`, `tasks.read`,
  `tasks.write`, `approvals.decide`. A read-scoped token must fail
  approval endpoints (tested). PKCE required; refresh rotation on.
- FCM: Capacitor push plugin + `google-services.json` (user's Firebase
  project) arrive in Phase 4; approvals also send email so a dead phone
  never blocks the queue. Push is a *notification channel*, never the
  continuity mechanism.

## Non-goals

- No agent authority over money movement (no payments processing, no
  sending on behalf without approval, no price changes).
- No multi-user/shared workspaces in v1 of the agent (single user per
  workspace; schema keeps `user_id` for later teams).
- No Android background guarantees — the phone only syncs in foreground
  and receives pushes; all continuity is server-side.

## Open decisions before Phase 0 implementation

1. Confirm Supabase (recommended) vs Cloudflare/Fly split.
2. Launch providers: OpenAI-compatible only, or +Anthropic in Phase 3?
3. Firebase project (user-owned) creation timing for Phase 4.
4. Email sender (domain + SMTP) for approval mail.
5. Cloud-link default: opt-in OFF (recommended — preserves today's
   Play privacy claims until the user enables it; enabling it requires
   the PRIVACY.md/Data-safety updates in Phase 5).
