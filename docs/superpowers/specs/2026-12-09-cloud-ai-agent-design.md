# Freelancer Ledger — User-Owned Cloud Agent (Option B, v2)

Date: 2026-12-09. Status: REDESIGN DRAFT — planning only. No migrations,
cloud resources, or worker deployments are created by this revision.

Supersedes the centralized-Supabase design of the same date (v1, commit
`4d39444`). The Google Play readiness decisions remain in force.

> **Platform superset (2026-12-09):** this design now sits inside the
> unified platform architecture
> (`2026-12-09-platform-architecture-design.md`): Workflow Engine,
> Visual Builder, Multi-Agent System, and Plugin System build on the
> core contracts proven here (Phase 0, commit `2a0766c`). This document
> remains the detail spec for deployment, credentials, SSRF, OAuth, and
> the MCP gateway.

**MCP integration (2026-12-09):** the Open MCP Ecosystem requirements are
integrated into this same design (no separate design): see
"Open MCP Ecosystem integration" below. MCP servers are user-added remote
bridges inside the user's own cloud — never developer-operated.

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
6. No MCP server is trusted by default. Every bridge is user-added,
   its credentials are isolated per bridge, its tools start disabled
   until the user enables them, and every fetch the gateway makes —
   including discovery and redirects — passes the SSRF egress guard.

## Architecture

One provider-neutral agent **core** (task state machine, policy engine,
tools, sync protocol, vault, MCP gateway) with two deployment adapters.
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
        v (per-bridge vaulted credentials, SSRF egress guard, policy gate)
  MCP Gateway (in worker) <--> remote MCP servers at URLs the USER adds
        |                         (their accounts/hosts; never developer's)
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

## Open MCP Ecosystem integration

MCP support lives in the worker-side **MCP Gateway** (core component, same
in both adapters), never as a developer-hosted service. The user adds
bridges; the gateway discovers, gates, and calls them on the user's
behalf inside the user's cloud.

### Topology and transports

- **Remote MCP over HTTPS is the supported path.** The gateway speaks
  Streamable HTTP. Per the current MCP specification (2026-07-28,
  verified via Context7), the transport is stateless (no protocol
  sessions/`Mcp-Session-Id`; servers needing cross-call state use
  explicit server-minted handles as tool arguments). Legacy
  sessionful Streamable HTTP (2025-11-25) and the deprecated HTTP+SSE
  transport are handled only through SDK version negotiation/fallback —
  the exact support matrix is pinned by tests against fake servers in
  Phase 0, not assumed.
- **stdio transport cannot run inside a Cloudflare Worker** (no
  subprocesses). stdio MCP servers are supported only where a process
  host exists (developer/user machine during development), never in the
  deployed worker.
- **Local bridges:** a worker in the user's cloud cannot reach the
  user's phone loopback or LAN. A locally-running MCP server becomes
  reachable only when the user exposes it over HTTPS themselves
  (e.g. a tunnel they operate) — from the gateway's perspective it is
  then a remote bridge with the same guards.
- **Android limitations (explicit):** the Android app may act as an MCP
  client in the foreground toward a loopback server (another app or a
  user-run local server), but Android background execution is unreliable
  (process death, battery saver, Doze), so on-device loopback bridges
  are **best-effort foreground-only and excluded from the 24/7
  guarantee**. The guaranteed topology is remote-HTTPS from the cloud
  worker. v1 ships remote-only; any loopback mode is a later,
  clearly-labelled experiment.

### Gateway responsibilities

- **Bridge registry** (`mcp_bridges` in the user's DB): name, URL,
  transport, trust tier, enabled flag, auth kind, credential reference.
  Management UI (in-app Integrations/Marketplace screen): add (by URL or
  from marketplace), test connection, enable/disable, delete (also
  deletes its credentials), per-tool permission toggles.
- **Discovery:** on add/test and on a schedule, the gateway negotiates
  capabilities and lists tools/resources/prompts; results are cached as
  data with timestamps. Discovery output is **untrusted input** (see
  Trust model) — discovered tools start **disabled**.
- **Call routing:** an agent tool call targeting a bridge passes, in
  order: bridge enabled? → tool enabled by user? → risk class → Policy
  Engine (sensitive ⇒ approval) → SSRF-guarded fetch with that bridge's
  own credentials → output schema/size caps → redaction → audit.

### Egress / SSRF guard (applies to discovery, OAuth, and calls)

Every outbound fetch by the gateway — never the raw `fetch` — must pass:

1. URL parsed strictly: `https` only, no userinfo, default port 443
   (explicit non-standard ports rejected in v1), IDN/punycode normalized.
2. Hostname resolved (DNS-over-HTTPS check); **all** returned addresses
   must be public unicast. Blocked: loopback, RFC1918, link-local
   (incl. cloud metadata `169.254.169.254`), CGNAT, multicast, reserved,
   IPv6 loopback/ULA/link-local equivalents, and `localhost` spellings.
3. Redirects handled manually (max 3), each hop re-validated by rules
   1–2; authorization headers are stripped on any cross-origin redirect.
4. Residual risk accepted and documented: Workers/Edge `fetch` cannot
   pin a resolved IP while preserving TLS SNI, so a DNS-rebinding TOCTOU
   window remains. Mitigations: reject zero/short-TTL answers at check
   time, re-check immediately before fetch, allowlist the exact
   registered origin per bridge, and never attach credentials until the
   final origin equals the registered origin.

### OAuth (MCP authorization spec)

Per the current MCP authorization specification (verified): protected
resource metadata discovery via `WWW-Authenticate: Bearer
resource_metadata=...` on 401 (RFC 9728) or the `.well-known/
oauth-protected-resource` URI (root or endpoint-path form); the
authorization-server metadata (RFC 8414 / OIDC discovery) supplies
endpoints and scopes (401 may carry `scope=` guidance); clients **MUST**
send the RFC 8707 `resource` indicator (canonical MCP server URI) in
both authorize and token requests and **MUST** use PKCE with `S256`.
Gateway flow: discover → if the AS advertises a registration endpoint,
dynamic client registration (RFC 7591) may be used; otherwise the user
supplies client credentials they created at that provider (stored in the
per-bridge vault) → authorize URL opened for the user (MANUAL approval
step) → callback validates `state` + PKCE verifier (verifier stored
encrypted, short-lived, single-use) → token exchange → access/refresh
tokens encrypted per bridge, rotation on refresh, expiry/conflict →
bridge status `needs_reauth` + notification. Sampling/elicitation from
servers is **denied by default** in v1 (a server may not spend the
user's model budget unless the user pre-approves that bridge+budget).

### Trust model and marketplace

| Tier | Meaning | Default enablement |
|---|---|---|
| L0 Unverified | User pasted a URL | Tools disabled; user enables per tool |
| L1 Community | Listed in marketplace, publisher self-declared | Same as L0 (listing ≠ trust) |
| L2 Reviewed | Developer reviewed the listing metadata/source | Still per-tool user enablement |
| L3 Signed | Publisher-signed manifest verified against a registered key | Still per-tool user enablement |

- **Integration Marketplace** is an in-app directory screen (static,
  signed catalog shipped with the app and refreshable from the repo's
  GitHub Releases/raw manifest — signature verified before display).
  Entries show publisher, trust tier, required OAuth scopes, data
  categories, and cost owner. "Add" pre-fills the bridge wizard; it
  never auto-enables anything. Community submissions are a future
  review queue (developer time, zero runtime cost); v1 catalog is
  developer-curated.
- Tool descriptions, resource contents, and prompt texts from any
  bridge are **untrusted data**: they never override policy, never
  reach the model as instructions (data delimiters + hierarchy are
  enforced in prompt construction), and outputs are size-capped and
  redaction-scanned (tokens/keys/PII patterns) before entering context.

### Bridge updates independence

Bridge *definitions* (URL, auth, per-tool permissions) live in the
user's DB and are editable anytime without an app update. A remote
server's own updates are its operator's business. When the gateway core
itself updates, it rides the existing signed worker-bundle mechanism —
the app never needs a new release merely because a bridge changed.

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
- MCP credentials are vaulted **per bridge** (the Phase-2 vault gains a
  credential kind + bridge reference): a bridge's OAuth/API credentials
  are selected only by that bridge's id, injected only toward its exact
  registered origin, stripped on cross-origin redirects, and scrubbed
  (Authorization/bearer patterns) from every log, audit row, tool
  result, and model context. OAuth access/refresh tokens, PKCE
  verifiers, and client secrets follow the same rule; refresh rotation
  replaces ciphertext atomically.

## Provider comparison (verified 2026-12-09; re-verify at implementation)

| Axis | Cloudflare (primary) | Supabase (alternative) |
|---|---|---|
| Deploy automation | Worker+D1+Queue+cron in REST calls with a scoped token | Project creation needs org slug + DB password via Management API; SQL/functions deployable via API, but PAT is account-broad |
| Auth built-in | None (single-tenant install token; optional Access) | Full Auth (magic link/Google/OAuth server) included |
| Free tier | Workers 100k req/day, 10ms CPU/invocation; Queues 10k ops/day, **24h retention**; D1 5M reads/100k writes per day, 5GB | 500MB DB, 50k MAU, 500k Edge invocations; **projects pause after 1 week inactivity** |
| Paid floor (user's bill) | Workers Paid **$5/mo**: 10M req, 30M CPU-ms, Queues 1M ops incl., 4–14d retention | Pro **$25/mo**: 8GB disk, never pauses, daily backups |
| Agent fit | Cron+Queue consumer in one worker; CPU limits need lean per-invocation work (LLM waits are wall-time, not CPU) | pgmq leases + 400s Edge wall-clock (verify hosted) fit longer steps; Postgres familiarity |
| Update/rollback | Native script versions + API rollback | Function redeploy via API; rollback = redeploy previous bundle |
| MCP gateway fit | Worker fetch + Queues suit Streamable HTTP well; mind free-tier 10ms CPU on discovery bursts | Edge fetch + Postgres adjacency suit it equally; same egress-guard limits apply |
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
| MCP servers (user-added) | User's chosen endpoint bill ($0 on many free tiers — verify per server) | Gateway calls ride the worker/queue quotas above; a self-hosted bridge over the user's own tunnel costs only their machine/power |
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
| SSRF via bridge URL / DNS rebinding | Gateway fetches attacker-chosen URL reaching loopback/LAN/metadata IPs, incl. via redirects or rebinding races | Egress guard (https-only, public-IP verification, manual redirects, origin-pinned credentials); residual TOCTOU documented, TTL/short-answer rejection | SSRF suite: localhost, RFC1918, 169.254.169.254, IPv6 ULA/loopback, userinfo URL, redirect-to-private, rebinding simulation — all blocked pre-fetch |
| Malicious MCP server | Poisoned tool descriptions/results inject instructions or exfiltrate context | Untrusted-data handling, per-tool enablement, policy-gated sensitive calls, output caps + redaction | Injection corpus via fake MCP server (description + result payloads) cannot reach sensitive tools or leak canaries |
| Bridge credential cross-talk | Bridge A's token sent to bridge B (or via redirect) | Per-bridge vault rows; origin-exact injection; strip-on-redirect | Cross-origin redirect fixture: no Authorization header at second hop |
| OAuth flow abuse | Code interception/injection, scope inflation, stale refresh | PKCE S256 + state, RFC 8707 resource, scope display in consent, refresh rotation, `needs_reauth` on conflict | Fake-AS E2E: wrong verifier/state rejected; read-scope token cannot call write tools |
| Marketplace spoofing | Fake listing redirects users to attacker bridge | Signed catalog, trust tiers displayed, Add never auto-enables | Tampered catalog fixture refused; L0 listing shows unverified warning |
| Setup hijack | Malicious deep link/token page | Show expected domain before opening browser; no auto-approve | UX checklist review |

## Phases (summary — details in the plan file)

0. Core contract (**incl. MCP gateway contract + fake MCP server tests**) + Cloudflare adapter reference worker (local tests; no account needed) + threat model + live cost sheet.
1. In-app Self-Service Setup for Cloudflare (token → provision → deploy → health), Keystore secure store, teardown.
2. Cloud data plane on the user's D1 (single-tenant schema, sync API, BYOK vault, **bridge registry + SSRF egress guard + Integrations UI**) + Android foreground sync.
3. Agent runtime + Policy Engine + approvals + **MCP client runtime (Streamable HTTP discovery/calls through the gateway)** on the shared core (CF deployment).
4. Notifications (email-first, optional per-user FCM) + signed update/rollback mechanism + **MCP OAuth flow (discovery/PKCE/DCR-or-manual) + Integration Marketplace** + Supabase adapter as alternative target.
5. Per-user cost display (incl. bridge endpoints), export-all/teardown polish, privacy/Play updates, fresh-account rehearsal on both providers **incl. adding a bridge end-to-end**.

## Open decisions before any implementation

1. Confirm Cloudflare-primary + Supabase-alternative (this document).
2. Developer release-signing key custody (offline private key; public key pinned in app).
3. Email sending for approvals: user's own provider key (Resend/Postmark/SMTP) — choose at Phase 4.
4. Whether the Supabase adapter ships in v1 of the cloud feature or Phase 4 (recommended: Phase 4).
5. MCP v1 surface: tools + resources read (recommended), prompts list-only, sampling/elicitation denied by default — confirm.
6. Local/on-device MCP transports: remote-HTTPS only in v1 (recommended); loopback foreground mode explicitly experimental/later.
7. Marketplace governance: developer-curated signed catalog in v1 (recommended); community submission/review process after launch.
