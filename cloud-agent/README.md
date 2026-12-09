# Cloud Agent (User-Owned) — Phase 0

Local-only foundation for the optional 24/7 cloud agent. **Phase 0
creates no cloud resources, uses no real accounts or secrets, and does
not touch the Android app's local financial data (`fc1`/`fc1.bak`).**

## Layout

- `core/` — provider-neutral contracts and logic (no platform APIs):
  - `contracts.js` repository/crypto/transport interfaces + error types
  - `store-memory.js` in-memory reference adapter (idempotent tasks,
    fencing, append-only audit, cascades)
  - `tasks.js` task lifecycle (enqueue/claim/checkpoint/cancel/retry/DLQ/schedules)
  - `policy.js` risk inference + allow/deny/needs-approval with
    payload-hash-bound approvals and budget caps
  - `vault.js` per-owner credential vault (ciphertext only at rest)
  - `ssrf.js` egress guard (URL validation, public-IP checks, guarded fetch)
  - `redact.js` secret scrubbing for logs/results/context
  - `mcp-gateway.js` bridge registry, discovery, policy-gated tool calls
  - `mcp-fake.js` in-memory fake MCP servers (benign + malicious fixtures)
  - `crypto-node.js` Node AES-GCM adapter for local tests only
- `worker-cloudflare/` — skeleton Worker (`/health`, queue/scheduled
  handlers), `D1Store` adapter (SQL in `schema-d1.sql`). Not deployed
  anywhere in Phase 0; D1 execution against a real database is a
  Phase-1 rehearsal item.
- `worker-supabase/schema-postgres.sql` — reference Postgres translation
  proving the Supabase adapter path (applied nowhere in Phase 0).
- `adapters/README.md` — core→Cloudflare/Supabase primitive mapping.
- `tests/run.mjs` — contract + security suite (19 tests).

## Run

```bash
npm run test:cloud   # Phase-0 contract/security suite (offline)
npm test             # existing Android-app suite (unchanged, 40 tests)
```

## Phase 1 (Workflow Core, commit after 2a0766c)

- `core/workflows.js` — definition validation + immutable hash-stamped versions (save/restore/list, restore = new version).
- `core/expressions.js` — safe expression evaluator (no eval; own-property access; blocked keys; length/depth caps) + `{{ }}` templates.
- `core/engine.js` — checkpointed interpreter riding `TaskService` (execution = task, node run = checkpoint step, double fencing): built-in `trigger.manual/schedule/webhook` (passthrough stubs), `flow.set/filter/condition/loop` (bounded, `maxIterations` enforced), `util.throw`, `util.passthrough`; per-node retries, error ports, execution history.
- Repository interface extended additively (workflows/versions/executions); **Memory adapter only in this phase** — D1/Postgres implementations land with the Phase-4 cloud binding.
- Run: `npm run test:cloud` (19 Phase-0 tests + 13 workflow-core tests).

## Phase 2 (Node catalog, registry, triggers)

- `core/nodes-registry.js` — extensible provider registry with unified
  parameter schemas (required/type/enum validated at execution; output
  ports validated, wildcards like `case:*` supported).
- `core/nodes-builtin.js` — built-in catalog: `trigger.manual/schedule/
  webhook/poll`, `flow.set/filter/condition/switch/merge/wait/loop`,
  `logic.approve`, `finance.list_overdue/summarize_income/draft_invoice`
  (injected finance host; drafts only), `notify.email/push` (injected
  senders), `util.*`. External handlers' declared secrets are redacted
  from stored results by the engine.
- Engine gains: `flow.wait` (resumable pause, 7-day cap), `logic.approve`
  (durable pause → `waiting_approval`, resume/reject via
  `decideApproval`/`resumeExecution`, both layers requeued), switch
  `default` fallback, merge over executed upstream results.
- Honest limits: trigger handlers are execution-side passthroughs — real
  ingress (cron firing, webhook HTTP verification) arrives with the
  Phase-4 cloud binding (schedule→execution wiring is already proven
  through Phase-0 materialization in tests); merge follows the
  single-item model (no parallel join); workflow repositories remain
  Memory-only until Phase 4.
- Run: `npm run test:cloud` (19 + 13 + 12 tests).

## Phase 4 (Cloudflare binding — user-owned)

- `core/provisioning.js` — Cloudflare REST provisioner (verify token →
  D1 → Queue → schema → worker upload → cron → secrets → health),
  idempotent/resumable; teardown deletes only app-created resources.
- `worker-cloudflare/src/index.js` — authenticated Worker API
  (workflows/versions/executions/tasks/approvals/sync) over the same
  engine; queue + scheduled handlers run real executions in chunks.
- `tools/build-worker-bundle.mjs` — single-file worker bundle
  (`dist/worker.js` + `www/cloud-worker-bundle.js` + schema asset).
- Android: `NativeSecureStorePlugin` (Keystore-wrapped secrets),
  cloud setup wizard (`www/js/cloud-setup-main.js`), cloud client
  (`www/js/cloud-client.js`: sync import/merge, publish-and-run polling),
  Settings cloud card, builder Local/Cloud run selector.
- Tests: `tests/phase4-d1.test.mjs`, `phase4-worker.test.mjs`,
  `phase4-cloud.test.mjs` (fake CF API + bundle import + client/worker
  integration). No real account is contacted by tests.

## Phase 5 (Multi-Agent System)

- `core/agents.js` — agent registry (seeded specialists + supervisor),
  runtime (allowlisted tools, scoped memory, budgets, approvals,
  audited runs), rule-based Supervisor (planning, delegation, conflict
  detection with finance re-delegation, synthesis). Delegation depth
  and step caps stop loops; specialists get least-privilege tool lists.
- `core/providers.js` — Mock provider (offline tests) +
  OpenAI-compatible BYOK adapter (injected fetch/key, usage costing,
  error scrubbing). Provider keys come from the vault per agent and
  never enter messages/logs.
- Workflow nodes `agent.run` / `agent.supervisor` execute agents
  inside the existing engine (local builder and cloud worker alike).
- Android: Agents screen (`www/js/agents-main.js`): seeded specialists,
  create/enable/disable agents, per-tool allowlists, budgets, memory
  scope, run counts from the audit trail. Local builder engine wires
  a real runtime (mock/openai-compatible providers; vault key via
  NativeSecureStore when present).
- Tests: `tests/phase5-agents.test.mjs` (16) in `npm run test:cloud`.

## Deliberately not in Phase 0

- No real MCP SDK transport (gateway consumes an injected transport
  interface; the TypeScript SDK is pinned and wired in Phase 3).
- No Cloudflare/Supabase account, token, migration, or deployment.
- No Android changes (setup wizard/sync UI arrive in Phases 1–2).
