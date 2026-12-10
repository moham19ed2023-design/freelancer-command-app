# Platform Implementation Plan (Workflow Engine + Multi-Agent + MCP + Plugins)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Build order note:** this plan supersedes the *sequencing* (not the
> architecture) of `2026-12-09-cloud-ai-agent.md`. Its Phase 1–2
> (self-service setup + data plane) now land inside Phase 4 below
> (Cloud Binding), because the engine must exist locally before there
> is anything for the cloud to execute. Phase 0 (commit `2a0766c`) is
> complete and reused as-is.

**Goal:** Grow Freelancer Ledger from a local finance app + agent core
into a user-owned AI automation platform: visual workflows, multi-agent
systems, MCP integrations, and an open plugin ecosystem — all running in
each buyer's own cloud at $0 cost to the developer.

**Architecture:** See `../specs/2026-12-09-platform-architecture-design.md` (module map M1–M13). The Phase-0 neutral core is the substrate: executions ride `TaskService` checkpoints/leases, sensitive steps ride `PolicyEngine` approvals, credentials ride the vault, egress rides the SSRF guard, and MCP rides the Phase-0 gateway contract.

**Tech Stack:** Existing vanilla Android app (builder UI in WebView), plain-JS core modules (`.mjs`, no build step — consistent with Phase 0), Cloudflare Worker/D1/Queues/Cron (primary binding), Supabase adapter (later), MCP TypeScript SDK (pinned in its phase), OpenAI-compatible provider adapter (BYOK).

**Spec:** `../specs/2026-12-09-platform-architecture-design.md` (+ `2026-12-09-cloud-ai-agent-design.md` for deployment/credentials/MCP detail)

## Global Constraints

- Nothing from Phase 0 is rewritten: new modules extend repository/core interfaces additively; conflicts are resolved by extending, never by forking behaviour.
- Local financial core (`fc1`, `norm()`, `fc1.bak`, money snapshots) is read-only for the platform except through explicit, policy-gated finance nodes.
- Workflows never embed credential values — references by id only; exports strip secrets and refuse to run with unresolved refs.
- AI-generated workflows are born disabled drafts; enabling any sensitive node requires the same approval path as manual execution.
- Developer-operated runtime cost stays $0 in every phase (user-owned cloud; static signed bundles only).

## Review Focus

- Engine correctness under failure: kill between nodes, lease expiry mid-loop, cancel during a branch — no double side effects, no lost checkpoints.
- Expression evaluator escapes (prototype pollution, arbitrary code paths) via workflow variables or AI-generated graphs.
- AI/generator or plugin outputs smuggling sensitive nodes past policy (auto-enable, credential invention, SSRF-unsafe HTTP nodes).
- Agent-to-agent delegation loops and budget exhaustion (runaway multi-agent spend on the buyer's key).
- Version-restore and sync conflicts silently overwriting newer definitions or executing a superseded version.

---

### Phase 0 — ✅ Complete (commit 2a0766c)

Neutral contracts, task service, policy, vault, SSRF guard, MCP gateway
+ fake servers, D1/Postgres schemas, 19/19 contract tests. No changes
in this plan touch it except additive interface extensions.

### Phase 1 — Workflow Core: definitions, versions, engine (FIRST MODULE)

**Files:**
- Create: `cloud-agent/core/workflows.js` (definition validation, version store operations), `cloud-agent/core/engine.js` (interpreter over TaskService), `cloud-agent/core/expressions.js` (safe evaluator), extend `cloud-agent/core/contracts.js` + `store-memory.js` with workflow/version/execution repositories
- Test: `cloud-agent/tests/workflows.test.mjs` (added to `run.mjs` suite or sibling runner kept consistent)

**Interfaces:**
- Consumes: Phase-0 `store`, `TaskService` (execution = task, node run = checkpoint step, fencing on every write), `appendAudit`.
- Produces: `validateWorkflow(graph)`, `saveWorkflowVersion({author,label})`, `restoreVersion(workflowId,versionId)`, `createExecution({workflowId,versionId,trigger,owner})`, `runExecutionStep(...)` used by local and cloud executors alike.

- [ ] **Step 1:** Definition schema + validator: unique node ids, typed connections, port-name checks, cycle detection (loop nodes own their back-edges), credential-ref format, size caps. Invalid graphs rejected with located errors.
- [ ] **Step 2:** Versioning: immutable snapshots with author (`user|ai|plugin|import`), label, graph hash; head pointer moves only forward; restore writes a new version.
- [ ] **Step 3:** Expression subset evaluator (`$json`, `$vars`, `$node["id"].json`, comparisons, boolean logic, template strings) — no `eval`, prototype-pollution-proof lookups, depth/size limits.
- [ ] **Step 4:** Interpreter: sequential/branch traversal, condition & switch ports, loop node with index/count + engine-enforced `maxIterations`, set/filter/merge/wait nodes, per-node retry via TaskService fail/backoff, `onError` modes (stop/continue/fail-branch), error-workflow dispatch, execution record with per-node redacted results.
- [ ] **Acceptance:** fixture workflows execute deterministically — condition branch both ways, loop bounded at maxIterations (fails safe, not infinite), error branch fires on a throwing node, retry-then-succeed, cancel mid-loop leaves no further node writes (fencing), restore reproduces an older graph byte-identical.
- [ ] **Security tests:** evaluator escape corpus (constructor/prototype access, nested brackets, oversized expressions) all rejected; credential-looking values in parameters rejected at validation; execution logs contain no secrets (canary params scrubbed).

### Phase 2 — Built-in node catalog + triggers (local executors, fake transports)

**Files:** Create `cloud-agent/core/nodes-builtin.js`, `cloud-agent/core/triggers.js`; extend engine node registry.

**Dependencies:** Phase 1.

- [ ] **Step 1:** Node providers as pure `(context) => output` functions with parameter schemas: `trigger.manual`, `trigger.schedule`, `trigger.webhook` (secret-verified stub), `trigger.poll` (cursor-based, fake transport in tests), `flow.*` (from Phase 1), `finance.list_overdue`, `finance.summarize_income`, `finance.draft_invoice` (draft = `draft` risk; operates via an injected finance-data host interface — local app data on device, mirror data in cloud), `notify.email/push` (fake senders in tests), `logic.approve` (pauses execution into `waiting_approval`).
- [ ] **Step 2:** Trigger registry: schedule materialization reuses TaskService schedules with deterministic idempotency; webhook definitions carry only a secret *reference* (vault), never the secret; poll cursors persist in the store.
- [ ] **Acceptance:** schedule trigger fires once per slot through the Phase-0 materializer; webhook stub accepts valid-secret payloads and rejects bad ones without executing; finance read nodes return correct overdue/summary fixtures.
- [ ] **Security tests:** webhook secret compared in constant time (adapter-level), payload size/schema caps enforced, poll cursor tampering cannot widen queries (host-scoped), finance write-shaped nodes classified sensitive by default.

### Phase 3 — Visual Workflow Builder (Android, offline-first)

**Files:** Create `www/js/builder.js` + builder styles in `www/css/app.css`, modify `www/js/ui.js`/`main.js` (Workflows section), `www/js/i18n.js` (new keys, parity enforced).

**Dependencies:** Phases 1–2 (schemas drive inspector forms).

- [ ] **Step 1:** Canvas (SVG): drag nodes, pan/zoom, tap-first connect mode for touch, port/cycle validation inline, multi-select/delete, undo/redo stacks, minimap optional.
- [ ] **Step 2:** Inspector: forms generated from node parameter schemas (types, selects, credential pickers showing refs by label only), disabled-node toggles, risk badges from the policy classifier.
- [ ] **Step 3:** Lifecycle UI: drafts autosave locally, Publish creates a version (M1), Versions list with restore, Import/Export JSON (secrets stripped + warned), local manual test-run showing per-node outputs with redaction.
- [ ] **Acceptance:** build the Phase-1 fixture workflows entirely by touch in the emulator/browser harness, publish, restore an older version, export/import round-trip with zero credential leakage; builder remains fully usable in airplane mode.
- [ ] **Security tests:** imported JSON with embedded secret-shaped values is rejected/sanitized at import; DOM rendering of node names/params is escaped (XSS corpus in names/descriptions); autosave never persists credential values.

### Phase 4 — Cloud binding: user-owned setup + cloud execution (CF primary)

**Files:** As in `2026-12-09-cloud-ai-agent.md` Phases 1–2 (setup wizard, Keystore store, D1 schema for workflows/executions, sync of definitions) — reusing that plan's steps verbatim where they touch provisioning/sync/vault.

**Dependencies:** Phases 1–3 (there is now something worth deploying); Phase-0 worker skeleton.

- [ ] **Step 1:** Self-service setup (Cloudflare): scoped token → provision D1/Queue/Worker → health check → teardown (per the v2 design's automation matrix; manual steps badged).
- [ ] **Step 2:** Sync definitions + versions + execution summaries (foreground, opt-in, explicit first-link confirmation per existing design); cloud executor runs the same engine (M2) from queue/cron/webhook entries; executions record `owner:"cloud"`.
- [ ] **Acceptance:** fresh-account rehearsal: setup completes after token paste; a scheduled workflow executes with the phone powered off; toggling cloud off leaves local builder/manual runs intact; teardown removes all resources.
- [ ] **Security tests:** setup/update host allowlist (from v2 plan), token canaries across logs, unauthenticated worker probes → 401, definition-sync cannot overwrite `fc1` invariants (money snapshots immutable in mirror).

### Phase 5 — AI providers + Multi-Agent System (M11+M5)

**Files:** Create `cloud-agent/core/providers/` (OpenAI-compatible adapter), `cloud-agent/core/agents.js` (definitions, supervisor, delegation), agent nodes in the catalog.

**Dependencies:** Phases 1–2 (nodes/tasks), Phase 4 vault usage patterns (adapter is cloud/local agnostic).

- [ ] **Step 1:** Provider adapter behind the Phase-0-style injected interface: chat with tool calls, usage accounting into usage counters, timeout/error classification, model routing per agent/node config.
- [ ] **Step 2:** Agent definitions + runtime: specialists as callable agents; supervisor routes by rules first (overdue→finance, draft comms→communications) with optional LLM-router behind policy; delegation creates child tasks with scoped, redacted context packets; handoff results checkpointed like steps.
- [ ] **Step 3:** Guardrails: per-agent tool allowlists intersected with policy (an agent can never exceed its allowlist even if the model asks), per-agent/day budgets, loop/depth caps on delegation chains, memory scopes (`none|task|user`) with retention.
- [ ] **Acceptance:** a two-agent fixture (supervisor → finance specialist → draft reminder) completes with correct tool gating; delegation loop fixture terminates at depth cap; budget cap pauses the parent execution into approval.
- [ ] **Security tests:** specialist with read-only allowlist cannot invoke draft/sensitive tools even when the supervisor prompt requests it; context packets contain no vault secrets (canary); agent-authored text is untrusted at every downstream node.

### Phase 6 — MCP runtime: real transport, OAuth, marketplace (M6)

**Files:** Extend `cloud-agent/core/mcp-gateway.js` transport factory with the pinned TypeScript SDK Streamable HTTP client; OAuth flow module; marketplace catalog + UI (design in cloud spec).

**Dependencies:** Phases 2–3 (MCP tool node + builder), Phase 4 (runs in user's worker).

- [ ] **Step 1:** Real transport: initialize/capability negotiation, tools/resources/prompts discovery caching, stateless current-revision calls with legacy negotiation fallback pinned by contract tests.
- [ ] **Step 2:** OAuth: RFC 9728 discovery, AS metadata/scopes, PKCE S256 + RFC 8707 resource, DCR-or-manual client credentials (vaulted per bridge), refresh rotation, `needs_reauth` surfacing.
- [ ] **Step 3:** Marketplace: signed catalog (verified before display), trust tiers L0–L3, add-from-listing prefill; tools still start disabled.
- [ ] **Acceptance:** E2E against a local fake MCP HTTP server (discover → enable read tool → call through policy); OAuth E2E against a fake AS (PKCE happy path + negatives); marketplace tamper fixture refused.
- [ ] **Security tests:** the v2 SSRF/OAuth/injection suites become live-transport tests (redirect auth-strip, scope enforcement, poisoned descriptions), plus sampling/elicitation denied-by-default verification.

### Phase 7 — Plugin & Extension System (M7)

**Files:** Create `cloud-agent/core/plugins.js` (manifest validation, registry, lifecycle), declarative HTTP/template node provider, plugin settings UI.

**Dependencies:** Phases 2 (node registry), 3 (settings UI), 4 (signed bundle channel reuse), 6 (trust/signing patterns).

- [ ] **Step 1:** Manifest schema + install lifecycle: discovered → installed-disabled → enabled → update (signature/hash verified like worker bundles) → rollback/disable/delete (credentials cascaded). Plugins register node/tool providers only through the registry interface — core files untouched by installs.
- [ ] **Step 2:** Declarative plugins v1: HTTP request nodes (SSRF-guarded egress, host allowlist from manifest), template/transform nodes, polling sources with cursors. Code-bearing plugins are out of v1 scope (future sandboxed phase with its own review).
- [ ] **Step 3:** Permission model: manifest-declared egress hosts, credential kinds, and risk classes are enforced by the gateway/policy layer, not trusted from the plugin.
- [ ] **Acceptance:** install a fixture declarative plugin → its node appears in the builder palette → executes against a fake HTTP endpoint within its allowlist; disable removes it from palette/execution; update replaces capabilities atomically.
- [ ] **Security tests:** plugin attempting egress outside its manifest allowlist is blocked; unsigned/bad-hash bundle refused; plugin cannot read other plugins'/bridges' credentials (isolation fixtures); sensitive plugin nodes still require approval.

### Phase 8 — AI Workflow Generator (M13)

**Files:** Create `cloud-agent/core/generator.js` (prompt→plan→graph pipeline), builder integration (generate → diff preview → edit → publish).

**Dependencies:** Phases 1–3 (schema/validation/builder), 5 (provider adapter).

- [ ] **Step 1:** Generation pipeline: clarify-or-proceed on ambiguity, structured graph output validated by M1, policy lint (sensitive nodes flagged, credential refs become placeholders to pick later, HTTP nodes SSRF-scanned, loops require explicit caps), saved as disabled draft authored by `ai`.
- [ ] **Step 2:** Refinement loop: chat/edit operations produce new versions with diffs; user edits in the builder between generations; nothing auto-enables — publishing/enabling is an explicit user act.
- [ ] **Acceptance:** NL fixtures ("كل يوم ٩ صباحاً لو في فاتورة متأخرة ابعت تذكير" and English equivalents) generate valid, lint-clean drafts that a tester can enable and run; hostile/ambiguous prompts produce questions or safe drafts, never auto-enabled sensitive flows.
- [ ] **Security tests:** prompt-injection via connected data cannot alter the generated graph's policy flags; generated graphs cannot reference credentials by value or invent secret hosts; generator output cannot bypass validation (fuzzed malformed graphs rejected).

### Phase 9 — Observability hardening, Supabase adapter, launch rehearsals (M10 + M12 alt)

**Files:** Modify worker-cloudflare (execution explorer APIs), create `cloud-agent/worker-supabase/` adapter, analytics screens.

**Dependencies:** All previous phases.

- [ ] **Step 1:** Execution explorer + analytics: per-workflow/agent/bridge/provider usage and cost, failure alerts, retention settings for execution payloads.
- [ ] **Step 2:** Supabase adapter: same core contracts over Postgres/pgmq/Edge (schema in `worker-supabase/`), guided setup branch per v2 design.
- [ ] **Step 3:** Fresh-account rehearsals on both providers incl. builder→publish→scheduled run→MCP bridge→plugin install→AI-generated workflow, timed and recorded.
- [ ] **Acceptance:** rehearsal evidence pack (both providers, $0 developer cost); replay of a recorded execution from history reproduces its node trace; export/teardown verified.
- [ ] **Security tests:** final sweeps — IDOR/auth on all worker routes, SSRF live probes, OAuth negatives, plugin isolation, log canaries, deletion proof.

## Self-review notes

- Phase 0 is reused verbatim (task substrate, policy, vault, SSRF, gateway contract, schemas); the only sequencing change vs. the v2 cloud plan is *when* cloud binding happens (Phase 4), because the engine/builder are locally testable first and cloud setup then has a complete product to deploy.
- No module shrinks the platform: builder, multi-agent, plugins, generator, marketplace, and analytics are all first-class phases with their own acceptance gates.
- First build module after approval: **Phase 1 — Workflow Core (M1+M2)**, fully local against the in-memory adapter with the existing test harness.
