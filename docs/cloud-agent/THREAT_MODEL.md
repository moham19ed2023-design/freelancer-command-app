# Cloud Agent Threat Model (User-Owned Cloud v2 + MCP)

Scope: the optional cloud agent in the buyer's own cloud account.
Assets: provider tokens, BYOK AI keys, MCP/OAuth credentials, financial
mirror data, task/approval integrity, audit trail.

| # | Threat | Mitigation (phase) | Test evidence required |
|---|---|---|---|
| T1 | Provider token theft from device storage/logs | Android Keystore wrap; scoped token; masked paste + clipboard clear; never logged (P1) | Canary scan of storage/logs; host-allowlist unit test (P1) |
| T2 | Token sent to wrong host during setup/update | Provider-host allowlist in setup client; update flow contacts only GitHub Releases (bundles) + the user's provider API | Allowlist tests; network-capture checklist in rehearsal (P1/P4) |
| T3 | Tampered worker update bundle | Signature + SHA-256 verify with pinned public key before deploy; rollback path | Tampered/downgrade fixtures refused (P4) |
| T4 | Worker endpoint abuse | Per-install bearer (hashed, rotatable), rate limits, no public actions | Unauthenticated probe matrix → 401 (P2) |
| T5 | AI key exfiltration | Per-record AES-GCM vault; plaintext only in worker memory; redaction everywhere | Canary search across DB rows/logs/audit/results (P2–P3) |
| T6 | Prompt injection (client notes, MCP descriptions/results) steering sensitive tools | Instruction hierarchy, untrusted-data delimiters, policy default-deny sensitive, payload-bound approvals | Injection corpus incl. malicious fake MCP server (P3) |
| T7 | SSRF via bridge URL (incl. redirects, DNS rebinding) | Egress guard: https-only, public-IP verification of every answer, manual redirects (≤3), origin-pinned credentials; residual TOCTOU documented (fetch cannot pin IP + SNI) | SSRF suite P0 (guard) + live probes P2; rebinding simulation in P2 |
| T8 | MCP credential cross-talk | Per-bridge vault rows; credentials injected only to the registered origin; stripped cross-origin | Two-bridge isolation test (P0 core, re-run P2/P4) |
| T9 | OAuth abuse (code interception, scope inflation, stale refresh) | PKCE S256 + state, RFC 8707 resource, scope display at consent, refresh rotation, `needs_reauth` | Fake-AS E2E + negatives (P4) |
| T10 | Zombie worker writes after cancel/reclaim | Fencing version on every conditional write | Stale-writer tests (P0 core, retained) |
| T11 | Marketplace spoofing | Signed catalog verified before display; trust tiers; Add never auto-enables | Tampered catalog fixture (P4) |
| T12 | Stranded setup (resources created, worker broken) | Idempotent resumable steps; teardown deletes everything via API | Fresh-account teardown rehearsal (P1/P5) |
| T13 | Risk-class heuristic misses a sensitive tool | Heuristic only *proposes* a class; user sees and confirms per-tool permissions; sensitive verbs bias to approval | Fixture tools incl. underscore/case variants (P0) |

Residual risks accepted explicitly: DNS-rebinding TOCTOU window (T7);
heuristic misclassification until the user reviews per-tool permissions
(T13); developer sandbox accounts used in implementation testing are
never referenced by shipped code (verified by grep in release checks).
