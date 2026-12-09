# Freelancer Ledger — Platform Architecture (Workflow Engine + Multi-Agent + MCP)

Date: 2026-12-09. Status: DESIGN DRAFT for user review — no code in this
revision, no cloud resources, no changes to Phase-0 components or local
financial data.

This is the unified architecture map that supersets the earlier
user-owned Cloud Agent design (`2026-12-09-cloud-ai-agent-design.md`,
which remains the detail spec for deployment, provisioning, credentials,
SSRF, OAuth, and the MCP gateway). Nothing in Phase 0 (commit `2a0766c`)
is rewritten or removed; every module below either **reuses** a Phase-0
component or **extends its interface** additively.

## Verified starting point (inspected 2026-12-09, not assumed)

`cloud-agent/` contains 19 files / ~1,550 lines with 19/19 contract
tests green: neutral repository interface (`contracts.js`),
`InMemoryStore` (idempotent tasks, fencing, append-only audit),
`TaskService` (leases/checkpoints/retries/DLQ/schedules), `PolicyEngine`
(risk classes, payload-bound approvals, budgets), AES-GCM vault,
redaction, SSRF egress guard, MCP gateway + fake servers (benign and
malicious), `D1Store` + Cloudflare worker skeleton, D1/Postgres DDL.
The Android app remains local-first (`fc1`/`fc1.bak`, 40 app tests).

## Platform module map

| # | Module | Responsibility | Reuses / extends |
|---|---|---|---|
| M1 | **Workflow Definition & Versioning** | versioned JSON graph: nodes, connections, variables, settings; immutable version snapshots (author = user/ai/plugin, label, hash); restore = new version, never mutation. Pattern reference: n8n workflow version history (list/restore, verified via docs) | Repository interface extended additively (new workflow tables); audit from Phase 0 |
| M2 | **Workflow Engine** (interpreter) | graph validation, safe expression subset, condition/switch/loop/set/filter/merge/wait execution, per-node retries, error branches, checkpointed step execution, execution history | **TaskService is the substrate**: one execution = one task; each node run = one checkpoint step with fencing |
| M3 | **Node Catalog (built-ins)** | trigger/flow/logic/finance/notify/AI/MCP/plugin node types with typed parameter schemas driving both the builder forms and validation | Finance nodes wrap existing domain logic via a data-host interface; MCP node delegates to M6 |
| M4 | **Visual Workflow Builder** (Android) | touch-first drag-and-drop canvas (SVG DOM for accessibility/testability), node palette + search, port connections with connect-mode for touch, generated inspector forms from parameter schemas, undo/redo, draft autosave, publish-as-version, import/export JSON (credentials stripped) | Local definitions store mirrors M1; works fully offline |
| M5 | **Multi-Agent System** | agent definitions (role, model ref, tool allowlist, budget, memory scope); supervisor routing (rules first, LLM-router optional); specialists (finance, communications, research, operations); delegation/handoff as nested checkpointed tasks; shared context packets (redacted, scoped) | TaskService delegation, PolicyEngine approvals, vault BYOK, provider abstraction (M11) |
| M6 | **MCP Gateway & Marketplace** | existing Phase-0 gateway extended to the real SDK transport; remote bridges, discovery, OAuth (PKCE/discovery/DCR-or-manual), trust tiers L0–L3, signed catalog | Phase-0 gateway/ssrf/redact unchanged in contract; real transport lands in its phase |
| M7 | **Plugin & Extension System** | plugin manifests (id, version, publisher, signature, trust tier, capabilities, egress allowlist, credential kinds, risk classes); lifecycle install→disabled→enable→update→rollback; declarative HTTP/template nodes in v1; sandboxed code nodes only later behind explicit warning+approval | Marketplace trust/signing machinery shared with M6; plugins register through the node-provider interface — core is never edited to add one |
| M8 | **Triggers, Events & Schedules** | manual, schedule/cron, webhook (per-workflow secret on the user's worker), polling (state cursors), internal events (sync entity changes such as invoice overdue/paid) | Schedule materialization + deterministic idempotency from TaskService |
| M9 | **Credentials, Permissions & Approvals** | generalized vault (AI/MCP/plugin/webhook kinds), credential references by id only inside workflows, per-tool/node permission matrix, approval inbox, budgets | Phase-0 vault + policy, extended kinds |
| M10 | **Observability & Analytics** | execution history explorer, per-node timelines, redacted step logs, unified audit, per-workflow/agent/bridge/provider usage + cost analytics, failure/budget alerts | Audit append-only store; usage counters from Phase 0 |
| M11 | **AI Providers** | OpenAI-compatible adapter first (BYOK), model routing per agent/node, usage accounting; Anthropic adapter later | Vault decryption-in-memory-only rule from Phase 0 |
| M12 | **Cloud Deployment Binding** | user-owned provisioning/update/teardown (existing v2 design): Cloudflare primary (Worker+Queues+Cron+D1), Supabase adapter later; executes scheduled/webhook/agent/MCP workflows 24/7 | Phase-0 D1Store/worker skeleton + v2 setup/update design unchanged |
| M13 | **AI Workflow Generator** | natural-language → validated graph draft (author=`ai`, starts disabled/draft), schema + policy lint (sensitive nodes flagged, credential placeholders never invented values, SSRF-scanned HTTP nodes), conversational refinement as new versions, manual edit in M4 before enable | M1 validation, M11 providers via user's worker, M9 policy defaults |

### Module relationships (dependency direction)

```
M13 Generator ──> M1 Definitions <── M4 Visual Builder (Android, offline)
                     ^  ^
M5 Agents ──> M2 Engine ──> M3 Node Catalog ──> M6 MCP Gateway
                     │            ├──────────> M7 Plugins
                     │            ├──────────> M11 AI Providers
                     v            └──────────> Finance/Notify nodes
              TaskService (Phase 0) ──> M12 Cloud Binding (CF primary)
M8 Triggers ──> M2        M9 Credentials/Policy/Approvals ──> all executors
M10 Observability observes M2/M5/M6/M7 (read-only over audit/usage stores)
```

Rules: M2 depends only on M1 + repository/policy/vault contracts (never
on Android or a specific cloud). M3 node providers register into M2;
M6/M7/M11 are node providers, not engine forks. M12 is the only module
that knows deployment specifics, and it consumes the same core
interfaces Phase 0 already proved against two stores.

## Workflow definition model (M1/M2 contract sketch)

```json
{
  "id": "wf_...", "name": "Overdue invoice reminder",
  "variables": { "minAmountMinor": 0 },
  "settings": { "errorWorkflowId": null, "timezone": "Africa/Cairo" },
  "nodes": [
    { "id": "n1", "type": "trigger.schedule", "typeVersion": 1,
      "position": [240, 300], "parameters": { "cron": "0 9 * * 1-5" } },
    { "id": "n2", "type": "finance.list_overdue", "typeVersion": 1,
      "position": [480, 300], "parameters": {}, "credentials": {} },
    { "id": "n3", "type": "flow.condition", "typeVersion": 1,
      "position": [720, 300],
      "parameters": { "expression": "$json.count > 0" } },
    { "id": "n4", "type": "notify.email", "typeVersion": 1,
      "position": [960, 210], "parameters": { "subject": "متأخرة: {{$json.count}}" } },
    { "id": "n5", "type": "logic.approve", "typeVersion": 1,
      "position": [960, 390], "parameters": {}, "disabled": false }
  ],
  "connections": {
    "n1": { "main": [[{ "node": "n2", "type": "main", "index": 0 }]] },
    "n3": { "true": [[{ "node": "n4", "type": "main", "index": 0 }]],
            "false": [[{ "node": "n5", "type": "main", "index": 0 }]] }
  }
}
```

- Expressions: a safe path/filter subset over `$json`, `$vars`, `$node`
  (no `eval`, no arbitrary JS in workflows). Code-bearing nodes exist
  only as signed plugins behind M7 sandboxing + approval.
- Loops are explicit loop nodes with index/count variables and a hard
  `maxIterations` guard (engine-enforced, tested).
- Errors: per-node `onError: stop|continue|failBranch`; workflow-level
  `errorWorkflowId` runs a dedicated error execution; every node run is
  checkpointed, so cloud executions resume after worker death exactly
  like Phase-0 tasks.
- Versions: every save (manual, AI, import, restore) writes an immutable
  snapshot `{versionId, workflowId, author, label, graphHash, createdAt}`;
  executions always pin the version they started from.

## Local (Android) vs user-cloud responsibility split

| Capability | Android (local, offline-capable) | User's cloud worker (24/7) |
|---|---|---|
| Visual builder, definition editing, versions list | ✅ full | — (receives published versions via sync) |
| AI workflow generation | ❌ needs model call | ✅ via user's worker + BYOK (device-offline generation impossible by design) |
| Manual run of local-safe nodes (set/filter/condition/merge, local finance reads) | ✅ foreground execution | ✅ same engine, cloud data mirror |
| Scheduled/webhook/polling triggers | ❌ (OS background limits) | ✅ cron/queue/webhook on user's account |
| Multi-agent loops, MCP calls, polling integrations | ❌ | ✅ |
| Approvals | ✅ inbox + push deep-link (foreground to act) | ✅ creates approval requests, waits durably |
| Executions/logs/analytics UI | ✅ reads synced records | ✅ records everything server-side |

**Execution ownership** is explicit per run (`owner: device|cloud`):
manual "Run on this phone" stays local; triggers and hand-offs to cloud
record `owner: cloud` with the same execution-history shape, so the UI
never needs two viewers.

## Phased build order (detail in the plan file)

0. ✅ **Done (Phase 0):** neutral core, tasks/policy/vault/SSRF/MCP-gateway contracts + Cloudflare skeleton.
1. **Workflow Core (M1+M2)** — definitions, versions, engine, histories. ← **first module after approval**
2. **Built-in nodes + triggers (M3+M8)** — local executors first, fake transports for webhook/poll.
3. **Visual Builder (M4)** — Android canvas/inspector/import-export.
4. **Cloud Binding (M12)** — user-owned setup, sync of definitions, cloud execution of triggers (prior v2 Phases 1–2 land here, reusing their design).
5. **Multi-Agent + AI Providers (M5+M11)** — specialists, supervisor, delegation, budgets.
6. **MCP Runtime (M6)** — real SDK transport, OAuth flow, marketplace.
7. **Plugin System (M7)** — manifests, lifecycle, declarative nodes, signed updates.
8. **AI Generator (M13)** — NL→draft graph with lint + manual edit loop.
9. **Observability hardening + Supabase adapter + both-provider rehearsals (M10)**.

Each phase in the plan file carries dependencies, acceptance tests, and
security tests. Costs stay $0 to the developer throughout; per-buyer
costs follow the v2 cost model plus execution-volume guardrails
(auto-pause caps so a runaway loop cannot spend the buyer's AI budget).

## What is deliberately NOT decided yet (needs user input at those phases)

- Expression-language surface beyond the safe subset (v1 recommendation: paths/filters/comparisons only).
- Whether code-node plugins (sandboxed JS/WASM) ever ship, and under what signing/approval bar (v1: declarative only).
- Agent framework adoption (recommendation: none in v1 — custom supervisor/specialists on Phase-0 contracts keep the Worker lean and portable).
- Marketplace curation throughput (who reviews L2 listings) — governance, not technology.
