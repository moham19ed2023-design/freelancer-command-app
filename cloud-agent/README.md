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

## Deliberately not in Phase 0

- No real MCP SDK transport (gateway consumes an injected transport
  interface; the TypeScript SDK is pinned and wired in Phase 3).
- No Cloudflare/Supabase account, token, migration, or deployment.
- No Android changes (setup wizard/sync UI arrive in Phases 1–2).
