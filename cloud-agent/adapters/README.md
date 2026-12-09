# Adapter compatibility map (Phase 0 proof)

The core (`cloud-agent/core/`) depends only on the repository interface
in `contracts.js`, an injected crypto adapter, an injected hash
function, an injected clock, and (for the gateway) an injected
transport factory + DNS resolver. Both deployment adapters below map
the same contract onto their platform primitives without core changes.

| Core concept | Cloudflare adapter (primary) | Supabase adapter (alternative, Phase 4) |
|---|---|---|
| Task store | D1 tables (`worker-cloudflare/schema-d1.sql`), `D1Store` in `worker-cloudflare/src/d1-store.js` | Postgres tables (`worker-supabase/schema-postgres.sql`), same repository methods in SQL |
| Queue lease | Queues message visibility ≈ `lease_expires_at`; claim reaps expired leases in `claimNext` | pgmq `read(queue, vt, qty)` — vt mirrors the lease; fencing via conditional `UPDATE ... WHERE version=?` |
| Scheduler | Cron Trigger every minute → `materializeSchedules()` | pg_cron every minute → pg_net POST worker (documented Supabase pattern) |
| Crypto | WebCrypto AES-GCM (`createWebCryptoAdapter` in worker index) | Deno WebCrypto — same interface, adapter-local |
| Hash | `crypto.subtle.digest` SHA-256 | same |
| MCP transport | Worker `fetch` (Streamable HTTP) behind SSRF guard | Edge `fetch` behind the same guard |
| Tenancy | Single-tenant per install (one user's account) | RLS owner policies + service-role worker scoping |

Phase-0 verification: the contract test suite (cloud-agent/tests)
runs against `InMemoryStore`; `D1Store` is exercised against a scripted
fake D1 binding (insert/get/fencing paths). Live D1/Postgres execution
is a Phase-1/4 rehearsal item, not a Phase-0 claim.

Phase-1 note: workflow/version/execution repositories were added to the
interface with **Memory-only** implementations so far. `D1Store` and the
Postgres schema gain those tables/methods with the cloud-binding phase;
until then the interface-parity test covers only the Phase-0 method set.
