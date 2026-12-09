# Freelancer Ledger — User-Owned Cloud Agent (Option B, v2)

Date: 2026-12-09. Status: REDESIGN DRAFT — planning only. No migrations,
cloud resources, or worker deployments are created by this revision.

Supersedes the centralized-Supabase design of the same date (v1, commit
`4d39444`). The Google Play readiness decisions remain in force.

## Decision history

- v1 (earlier 2026-12-09): one shared Supabase backend operated by the
  developer, all users as tenants. **Rejected** after the business-model
  decision below.
- **v2 (this document): User-Owned Cloud Infrastructure.** The app is sold
  as a one-time purchase (lifetime unlock). The developer must carry
  **zero ongoing operating cost per user**, so there is no shared backend,
  no developer account in the runtime path, and no developer-paid
  resources. Each buyer runs the agent in **their own** cloud account,
  with their own keys and their own consumption bill.

## Non-negotiable invariants

1. The shipped app never calls a developer-operated server for cloud
   features. The only developer-published artifacts are static,
   signed worker bundles on GitHub Releases (no serving cost to the
   developer; GitHub hosts release assets).
2. Cloud feature is **opt-in and OFF by default**. Local financial
   functions (`localStorage["fc1"]`, `norm()`, `fc1.bak`) work fully
   offline forever, unchanged. Nothing is uploaded automatically;
   enabling sync shows an explicit confirmation with record counts.
3. Every credential (cloud provider token, AI BYOK keys, OAuth grants,
   push/mail keys) belongs to the user, lives in the user's cloud or in
   Android-Keystore-wrapped storage on the user's device, and is never
   transmitted to the developer.
4. No developer account, API key, resource, or payment card is used by
   the setup flow. (A developer-owned *sandbox* account may be used
   during development testing only; the shipped app contains no
   reference to it and cannot reach it.)
5. The user can export everything and tear down the whole cloud
   deployment from inside the app. Teardown must not require the
   developer.

## Architecture

One provider-neutral agent **core** (task state machine, policy engine,
tools, sync protocol, vault) with two deployment adapters.
Each installation is **single-tenant by construction** (one user, one
cloud account): multi-tenancy/RLS machinery from v1 disappears on the
Cloudflare path; the Supabase adapter still uses RLS with the owner's
uid as defense in depth.

```
Android app (local-first core, unchanged)
  | 1. Opt-in cloud link (foreground sync only; Keystore-wrapped tokens)
  | 2. Setup wizard: provisions resources in the USER's account via
  |    provider REST APIs using a user-scoped token they created
  v
User's own Cloudflare account (primary)          <- or Supabase (alternative)
  - Worker "freelancer-ledger-agent"             - Edge Functions (same core)
    (API + queue consumer + cron handler)          (API + worker)
  - Queues: agent_tasks (durable, leased)        - pgmq queue
  - Cron Trigger: every minute enqueue due       - pg_cron every minute
    schedules + reap expired leases                materializes schedules
  - D1 database: mirror data, tasks, approvals,  - Postgres tables (RLS),
    vault ciphertexts, audit (append-only)         vault, audit
  - Worker secrets: master key, install token    - Edge secrets (same)
        |
        v (BYOK keys decrypted in worker memory only)
  AI providers chosen/configured by the user
        |
        v
  Notifications: email first; FCM only with the user's own Firebase project
```

Verified feasibility (2026-12-09): a whole Cloudflare Worker (code +
bindings + cron) can be uploaded in one REST call
`PUT /accounts/{id}/workers/scripts/{name}` (multipart metadata+code);
D1/Queues/tokens are account-scoped API resources a scoped token can
manage. Supabase projects can be created and Edge Functions/SQL applied
via the Management API with a personal access token — but that token is
account-broad, so the Supabase path is guided-manual by default with an
optional token-assisted mode (see Threat model).

## Self-Service Cloud Setup (buyer experience)

```
[Settings] Enable cloud agent (off by default)
  -> Warning screen: runs in YOUR account, costs are yours, limits shown
  -> Choose provider:  Cloudflare (recommended) | Supabase (alternative)
  -> MANUAL (browser, ~3 min): create/log in to provider account
       (App opens the provider signup; payment card only if the user
        later chooses a paid tier — never requested by the app)
  -> MANUAL approval: create a scoped API token
       (App deep-links to the token page; recommended scopes listed in-app:
        Cloudflare: Workers Scripts Edit + D1 Edit + Queues Edit,
        scoped to the single account. Supabase: create project manually,
        then optionally a personal access token for one-click deploy)
  -> Paste token + Account ID in app   [token wrapped by Android Keystore]
  -> AUTO: app creates D1/Queue (CF) or applies migrations (Supabase),
     uploads the bundled signed worker, sets cron/schedules + secrets
     (master key generated on-device, sent once over TLS to the user's
     own provider API), health-checks the worker endpoint
  -> MANUAL: paste AI provider key(s) in app -> sent only to user's worker
  -> Done: tests the link, shows endpoint + monthly free-estimate card
```

Automation matrix:

| Fully automatic (given the user's token) | Requires the user (app guides, cannot do) |
|---|---|
| Create D1 DB / Queue (CF) or apply SQL migrations (Supabase API) | Create the provider account; accept provider ToS |
| Upload worker bundle + bindings + cron trigger | Create/approve the scoped API token (dashboard click) |
| Set worker secrets (generated master key, install token) | Add payment card **only if** they choose a paid tier |
| Health check, schema init, version reporting | Create AI provider account + API key itself |
| Later: one-tap worker update + rollback (Phase 4 mechanism) | Firebase project (optional push, Phase 4) |

## Update mechanism (no developer server)

1. Developer publishes each worker release as a GitHub Release asset:
   bundle + SHA-256 + detached signature (developer release signing key;
   the *public* verify key is pinned in the app — it grants nothing).
2. In-app "Update cloud agent": app queries the public GitHub Releases
   API, downloads the bundle, verifies signature+hash, deploys to the
   user's provider with their scoped token, runs idempotent migrations,
   and health-checks. Cloudflare script versions give native rollback;
   the app offers one-tap rollback to the previous bundle.
3. The worker reports its version at `GET /health`; the app shows
   "cloud: vX (app bundle: vY)" so drift is visible.

## Credential protection (requirement 12)

- Provider tokens at rest on the phone: **Android Keystore-wrapped**
  AES-GCM via a small native plugin (same pattern as NativeFiles/
  NativeBilling); never plaintext in `localStorage`, never logged,
  masked input with clipboard-clear guidance after paste.
- Least privilege: Cloudflare scoped token limited to one account and
  the three permission groups above. Supabase PAT guidance: create for
  setup, **delete it in the dashboard when setup finishes** (app offers
  the deep link); updates ask the user to mint a fresh one — a stored
  long-lived PAT is explicitly warned against.
- AI keys: encrypted per-record (AES-GCM, random salt/nonce) in the
  user's own D1/Postgres vault; master key is a worker secret generated
  during setup; plaintext exists only in worker memory during a call.
- Worker endpoints are public URLs (workers.dev): every route requires
  the per-installation bearer token (hashed at rest, rotatable in-app);
  rate-limited; no unauthenticated route except a token-less health stub.
- Setup/update traffic is TLS to the provider's API domain only; the app
  never sends provider tokens to any other host (enforced by an allowlist
  check in the setup client + build-check).

## Provider comparison (verified 2026-12-09; re-verify at implementation)

| Axis | Cloudflare (primary) | Supabase (alternative) |
|---|---|---|
| Deploy automation | Worker+D1+Queue+cron in REST calls with a scoped token | Project creation needs org slug + DB password via Management API; SQL/functions deployable via API, but PAT is account-broad |
| Auth built-in | None (single-tenant install token; optional Access) | Full Auth (magic link/Google/OAuth server) included |
| Free tier | Workers 100k req/day, 10ms CPU/invocation; Queues 10k ops/day, **24h retention**; D1 5M reads/100k writes per day, 5GB | 500MB DB, 50k MAU, 500k Edge invocations; **projects pause after 1 week inactivity** |
| Paid floor (user's bill) | Workers Paid **$5/mo**: 10M req, 30M CPU-ms, Queues 1M ops incl., 4–14d retention | Pro **$25/mo**: 8GB disk, never pauses, daily backups |
| Agent fit | Cron+Queue consumer in one worker; CPU limits need lean per-invocation work (LLM waits are wall-time, not CPU) | pgmq leases + 400s Edge wall-clock (verify hosted) fit longer steps; Postgres familiarity |
| Update/rollback | Native script versions + API rollback | Function redeploy via API; rollback = redeploy previous bundle |
| Lock-in exit | Core is portable; D1 SQL is SQLite dialect | Core portable; Postgres schema richest |

Verdict: **Cloudflare primary** (scoped tokens + $5 paid floor + one-call
deploy), Supabase alternative for users who prefer managed Postgres/Auth
and accept PAT handling or $25/mo. Both are documented in-app with the
user's own costs before they choose — never presented as "free forever".

## Per-user cost model (developer's cost: $0 in all rows)

| Scenario | User pays provider | Notes |
|---|---|---|
| Cloudflare Free | $0 | Watch: 10ms CPU/invocation, queue retention 24h, 10k queue ops/day ≈ ~3,300 task deliveries/day max |
| Cloudflare Paid | $5/mo/user | When they need 5-min CPU, longer retention, or volume |
| Supabase Free | $0 | Watch: 500MB DB, possible pause (Phase 0 of v1 must be re-verified per-user; cron writes may count as activity [ASSUMPTION]) |
| Supabase Pro | $25/mo/user | No pause, backups |
| AI usage (BYOK) | User's provider bill | The app estimates per-task usage from provider counters; it never routes through developer keys |
| Push/email | $0 FCM with user's Firebase; email via user's own SMTP-key provider | Email-only is the default path |

## Threat model (summary; full version in Phase 0 deliverable)

| Asset | Threat | Mitigation | Test |
|---|---|---|---|
| Provider token on device | Theft from localStorage/logs | Keystore wrap, masked paste + clipboard clear, scoped token, rotation/revoke guidance | Static scan + log canary; Keystore unwrap fails with wrong key |
| Provider token in transit | Leak to wrong host | Allowlisted API hosts only; TLS; no analytics | Network capture test in setup E2E |
| Update bundle | Tampered worker code | Signature+hash verify with pinned public key; HTTPS from GitHub | Tampered-bundle fixture must refuse deploy |
| Worker endpoint | Stranger calls API/tasks | Per-install bearer (hashed), rate limit, no public actions | Unauthenticated probe matrix returns 401 |
| AI keys | Exfiltration via logs/prompts | Vault encryption, redaction, keys never in task payloads | Canary key search across logs/audit/results |
| Agent actions | Injection via client notes → sensitive tool | Policy engine default-deny sensitive, payload-bound approvals | Injection corpus test (Phase 3 of v1 plan, retained) |
| Setup hijack | Malicious deep link/token page | Show expected domain before opening browser; no auto-approve | UX checklist review |

## Phases (summary — details in the plan file)

0. Core contract + Cloudflare adapter reference worker (local tests; no account needed) + threat model + live cost sheet.
1. In-app Self-Service Setup for Cloudflare (token → provision → deploy → health), Keystore secure store, teardown.
2. Cloud data plane on the user's D1 (single-tenant schema, sync API, BYOK vault) + Android foreground sync.
3. Agent runtime + Policy Engine + approvals on the shared core (CF deployment).
4. Notifications (email-first, optional per-user FCM) + signed update/rollback mechanism + Supabase adapter as alternative target.
5. Per-user cost display, export-all/teardown polish, privacy/Play updates, fresh-account rehearsal on both providers.

## Open decisions before any implementation

1. Confirm Cloudflare-primary + Supabase-alternative (this document).
2. Developer release-signing key custody (offline private key; public key pinned in app).
3. Email sending for approvals: user's own provider key (Resend/Postmark/SMTP) — choose at Phase 4.
4. Whether the Supabase adapter ships in v1 of the cloud feature or Phase 4 (recommended: Phase 4).
