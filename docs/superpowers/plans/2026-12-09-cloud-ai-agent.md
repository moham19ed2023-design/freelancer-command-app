# User-Owned Cloud Agent Implementation Plan (v2 — replaces centralized plan)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Supersedes** the centralized-Supabase plan of the same date. Do not
> implement from the old revision. This revision creates **no** cloud
> resources, migrations, or deployments until a phase explicitly says so
> against a user-provided account.

**Goal:** Freelancer Ledger's optional 24/7 cloud agent runs entirely in each buyer's own cloud account (Cloudflare primary, Supabase alternative), provisioned and updated from inside the app, at zero ongoing cost to the developer.

**Architecture:** A provider-neutral agent core (tasks, queue leases, checkpoints, policy, approvals, tools, vault, sync) with two thin adapters — Cloudflare (Worker + Queues + Cron + D1) and Supabase (Edge Functions + pgmq + pg_cron + Postgres). Android stays local-first; the cloud link is opt-in, foreground-only sync, with tokens wrapped by the Android Keystore. Worker releases are signed bundles on GitHub Releases; the app verifies and deploys them into the user's account.

**Tech Stack:** TypeScript worker core, Cloudflare Workers/D1/Queues/Cron (primary), Supabase Postgres/pgmq/Auth (alternative), Capacitor Android + Keystore plugin (new), FCM/email (Phase 4), OpenAI-compatible adapter (BYOK).

**Spec:** `docs/superpowers/specs/2026-12-09-cloud-ai-agent-design.md`

## Global Constraints

- Developer-operated runtime cost must remain **$0**: no shared backend, no developer keys/accounts in any shipped flow, no paid resources created by agents or CI.
- Local core untouched: `fc1` schema/`norm()`/`fc1.bak` behaviour, offline financial functions, and the lifetime billing entitlement keep working with cloud disabled.
- Nothing auto-uploads: enabling the cloud link requires explicit confirmation listing what will sync.
- Credentials: provider tokens only in Keystore-wrapped storage; the setup client may contact only the chosen provider's API host (allowlist enforced + build-check updated per phase).
- Workers are single-tenant per installation; every route requires the installation bearer token (hashed at rest); audit log is append-only in the user's DB.
- No migrations/deploys against any real account except the developer's clearly-marked dev sandbox during implementation testing — never as a runtime dependency of the shipped app.

## Review Focus

- Provider token leakage (logs, clipboard, plaintext storage, wrong-host sends) during setup and update.
- Tampered or downgraded worker bundles deploying without signature verification.
- Worker endpoint abuse (unauthenticated task creation, approval forgery, replayed approvals).
- Agent side effects escaping policy (injection via client free-text, budget overruns, zombie-worker writes after cancel).
- Users stranded mid-setup (resources created, worker broken) without a working rollback/teardown path.

## Verified cost baseline (fetched 2026-12-09 — re-verify in Phase 0)

| Provider | Free (per user) | Paid floor (per user) | Key limits |
|---|---|---|---|
| Cloudflare | Workers 100k req/day, 10ms CPU/invocation; Queues 10k ops/day, 24h retention; D1 5M r/100k w per day, 5GB | Workers Paid $5/mo: 10M req, 30M CPU-ms, 1M queue ops incl. | Scoped API tokens (account-level permission groups) verified; one-call worker deploy via REST verified |
| Supabase | $0: 500MB DB, 50k MAU, 500k Edge invocations, OAuth 2.1 incl.; pauses after 1wk inactivity | Pro $25/mo: 8GB, no pause, daily backups | Management API project/SQL/function deploy needs account PAT (broad) — see threat model |

Developer cost in every row: **$0**. AI usage is BYOK on the user's provider bill.

---

### Phase 0 — Core contract, Cloudflare reference adapter (local only), threat model

**Files:**
- Create: `cloud-agent/core/` (task store, queue, policy, tools interfaces + in-memory adapter for tests), `cloud-agent/worker-cloudflare/` (Worker entry: fetch/queue/scheduled handlers), `docs/cloud-agent/THREAT_MODEL.md`, `docs/cloud-agent/COSTS.md`
- Test: `cloud-agent/core/*.test` (Node, no cloud account)

**Interfaces:**
- Produces: `AgentCore` contract — `enqueueTask`, `claimBatch(lease)`, `checkpoint`, `complete/fail`, `requestApproval`, `policyEvaluate`, `vaultPut/vaultGet` — implemented by an in-memory test adapter and the Cloudflare adapter.

- [ ] **Step 1:** Define core schemas (tasks incl. checkpoint+fencing version, approvals bound to payload hash, audit append-only, vault rows) as portable SQL-ish structures; document D1 and Postgres translations.
- [ ] **Step 2:** Implement core state machine against the in-memory adapter; tests: lease expiry redelivery, checkpoint resume skips done steps, cancel fencing (stale writer loses), idempotent enqueue, approval payload-hash binding.
- [ ] **Step 3:** Implement the Cloudflare adapter skeleton (Worker with fetch/queue/scheduled; D1 schema; Queues binding; cron every minute materializing schedules) runnable under a local Workers runtime/emulator — **no real account deployment in this phase**.
- [ ] **Acceptance:** core test suite green locally; adapter passes the same contract tests against a local D1/queue emulation.
- [ ] **Security tests:** in-memory adapter proves no secret fields exist in task payloads/logs (canary scan); threat model covers token theft, bundle tampering, endpoint abuse, injection, stranded setup.
- [ ] **Step 4:** Re-verify pricing/limits on official pages; write COSTS.md per-user tables (Free vs Paid, CF vs Supabase) exactly as shown to buyers in-app.

### Phase 1 — Self-Service Cloud Setup (Cloudflare) in Android

**Files:**
- Create: `www/js/cloud-setup.js` (wizard state machine, pure logic), Android `NativeSecureStorePlugin` (Keystore AES-GCM wrap/unwrap), modify settings UI (cloud section, default OFF), `tools/build-check.js` (provider-host allowlist)
- Bundle: worker build output embedded as an app asset (`cloud-agent/dist/worker.js` generated in CI/dev, committed hash recorded)

**Interfaces:**
- Consumes: user-pasted scoped Cloudflare API token + account id (Keystore-wrapped at rest on device).
- Produces: provisioned resources in the user's account (D1, Queue, Worker with cron + secrets), endpoint URL + installation token registered in-app; teardown action deleting all of it via API.

- [ ] **Step 1:** Wizard screens: warning/costs → provider choice → manual account/token steps (deep links, expected-domain display, paste with masked field + clipboard-clear guidance) → provisioning progress → health check → done. Every MANUAL step is visibly badged; AUTO steps show live status.
- [ ] **Step 2:** Provisioning client (Cloudflare REST only): create D1, create Queue, `PUT` worker script with bindings (D1/Queue) + cron triggers + secrets (master key generated on-device via WebCrypto, installation token), run schema SQL via D1 API, poll `/health` until the deployed version answers.
- [ ] **Step 3:** Failure recovery: each step idempotent and resumable; a failed setup can resume or fully teardown (delete worker/queue/db) from the wizard.
- [ ] **Acceptance:** on a fresh throwaway Cloudflare account (dev sandbox): user actions = create account, create token, paste token — everything else completes in-app; worker health OK; teardown leaves zero resources.
- [ ] **Security tests:** token absent from logs/localStorage (Keystore wrap verified; plaintext canary scan of app storage dump in test build); setup client refuses non-allowlisted hosts (unit test); scoped token probe cannot access billing/other accounts; clipboard cleared after paste (instrumented check or documented manual verification).

### Phase 2 — Cloud data plane on the user's D1 + foreground sync + BYOK vault

**Files:**
- Create: `cloud-agent/worker-cloudflare/src/sync.ts`, `vault.ts`; modify `www/js/cloud.js` (sync client), settings screens (cloud link status, provider-key entry)

**Interfaces:**
- Consumes: Phase-1 endpoint + installation token; local `fc1` state.
- Produces: single-tenant D1 tables (mirror entities with `server_seq`/tombstones, `sync_mutations` idempotency ledger, vault rows AES-GCM), sync API (`push`/`pull`), Android foreground sync with outbox.

- [ ] **Step 1:** Schema + sync API (push with mutation UUIDs, pull by seq cursor); client merge through existing `norm()` validation; `fc1.bak` preservation untouched on any parse failure.
- [ ] **Step 2:** Explicit first-link confirmation listing local record counts before anything uploads; sync log UI (last sync, pending count, conflicts).
- [ ] **Step 3:** Vault endpoints: save/list-masked/delete BYOK keys; per-record AES-GCM, master key from worker secret.
- [ ] **Acceptance:** offline edits on phone → reconnect → exactly-once push, pull on second device/session with no duplicates and unchanged money snapshots; first-link shows counts and uploads nothing before confirmation.
- [ ] **Security tests:** unauthenticated/wrong-token sync calls → 401; key plaintext absent from D1 rows, responses, logs (canary); installation-token rotation invalidates old token.

### Phase 3 — Agent runtime + Policy Engine + approvals (shared core, CF deployment)

**Files:**
- Create: `cloud-agent/core/providers/` (OpenAI-compatible adapter first), `cloud-agent/core/policy/`, `cloud-agent/core/tools/`, modify worker entry (queue consumer + cron)

**Interfaces:**
- Consumes: Phase-2 vault + mirror data; core contracts from Phase 0.
- Produces: scheduled/monitored tasks (overdue digest, income summary), draft-only tools auto-approved, sensitive tools gated by payload-bound approvals, per-user token/cost budgets.

- [ ] **Step 1:** Runtime loop: claim → policy check → step execution with checkpoints → usage accounting → complete/pause-for-approval; backoff + DLQ at max attempts.
- [ ] **Step 2:** Policy defaults: read/draft auto; send/delete/archive/export/price-changing = approval-required; daily budget caps; approvals expire and bind payload hash.
- [ ] **Step 3:** Redaction + instruction hierarchy: client free-text is data, never instructions; step/audit logs masked.
- [ ] **Acceptance:** scheduled overdue-digest completes with the phone offline/off; draft-invoice tool creates drafts only; budget cap pauses a runaway task; cancel mid-run writes nothing further (fencing).
- [ ] **Security tests:** injection corpus cannot reach a sensitive tool; canary BYOK absent from logs/results; expired/edited approval rejected; sensitive-without-approval denied + audited.

### Phase 4 — Notifications, signed update mechanism, Supabase adapter

**Files:**
- Create: `cloud-agent/worker-supabase/` (Edge adapter reusing core), `tools/release-worker-bundle.*` (build+sign+hash), modify Android (update checker/verifier/deployer, push registration)

**Interfaces:**
- Consumes: GitHub Releases assets (bundle + SHA-256 + signature), pinned developer **public** verify-key in app, user's provider token.
- Produces: email notifications first (user's own mail API key, Phase-4 provider decision); optional FCM with user's Firebase project; one-tap update + rollback on both providers; Supabase guided setup (manual project creation, then Management-API migrations/deploy, PAT-delete guidance).

- [ ] **Step 1:** Notify: task-complete/approval-requested via email; FCM only when the user supplies their Firebase config in-app.
- [ ] **Step 2:** Update flow: fetch latest bundle metadata from GitHub Releases API → verify signature/hash → deploy to user's provider → migrate → health-check → offer rollback (CF script versions / redeploy previous bundle).
- [ ] **Step 3:** Supabase adapter: SQL migrations + Edge deployment through the same core contract; setup wizard branch with PAT warnings and post-setup PAT deletion deep link.
- [ ] **Acceptance:** publish a test bundle → app offers update → worker version advances in the user's account and rollbacks cleanly; tampered bundle (flipped byte) is refused before deployment; Supabase fresh-project rehearsal completes setup.
- [ ] **Security tests:** signature-mismatch and downgrade fixtures rejected; update path never sends provider tokens to GitHub or any non-provider host (allowlist test); revoked PAT/token fails update gracefully with re-auth guidance.

### Phase 5 — Per-user costs UI, export/teardown polish, privacy/Play, launch gate

**Files:**
- Modify: `PRIVACY.md`, `docs/PLAY_STORE.md`, `docs/RELEASE_RUNBOOK.md`; create `docs/cloud-agent/ACCEPTANCE.md`

**Interfaces:** Produces the launch checklist evidence pack (both providers, fresh accounts).

- [ ] **Step 1:** In-app cost card: provider, plan tier detected/limits, worker version, usage pointers (deep links to provider dashboards); export-all (JSON of cloud data) + full teardown.
- [ ] **Step 2:** Privacy/Play updates: data leaves device only to the user's chosen provider when opted in; INTERNET justification; account/data deletion = teardown + provider account controls.
- [ ] **Step 3:** Fresh-account rehearsals: Cloudflare (Free→Paid boundary noted) and Supabase, timed screens recorded; fix every manual-step ambiguity found.
- [ ] **Acceptance:** rehearsal evidence in ACCEPTANCE.md (screenshots/timings per step, costs observed $0 to developer); export+teardown verified on both providers.
- [ ] **Security tests:** final IDOR/auth sweep on worker routes, log-canary re-run, dependency + bundle-signature audit, deletion test proves keys/tokens/data unrecoverable from the deployment.

## Self-review notes

- Developer cost is $0 by construction (no shared backend; GitHub Releases static only; public verify-key carries no authority).
- Every earlier requirement (queue, 24/7 continuity, push, BYOK, OAuth-ready scopes, policy, cancel, audit) maps to Phases 2–4; OAuth for external apps lands on the Supabase adapter (built-in OAuth 2.1 server) in Phase 4, with the CF path using scoped bearer tokens until/unless an external-app requirement forces an OAuth layer on the worker.
- Nothing in this plan creates resources or spends money; Phase 1+ executions happen only in accounts the user provides for that purpose.
