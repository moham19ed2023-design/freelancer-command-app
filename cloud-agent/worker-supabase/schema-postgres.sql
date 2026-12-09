-- Freelancer Ledger agent schema for Supabase Postgres (alternative
-- adapter, Phase 4). Phase 0: reference DDL only — the core contract is
-- adapter-neutral (cloud-agent/core/contracts.js); this file proves the
-- Postgres translation exists. NOT applied anywhere in Phase 0.
--
-- Mapping notes:
--  * D1 INTEGER booleans -> BOOLEAN, TEXT timestamps -> TIMESTAMPTZ
--  * JSON columns -> JSONB
--  * RLS: ENABLE + FORCE ROW LEVEL SECURITY on every tenant table;
--    policies are owner-scoped (auth.uid() = user_id) with USING for
--    reads and WITH CHECK for writes; audit_logs gets SELECT/INSERT
--    only for the owner role (append-only enforced by grants).
--  * Queue: pgmq.create('agent_tasks_queue'); worker claims with
--    pgmq.read(queue, vt_seconds, qty) — vt mirrors lease_expires_at,
--    fencing mirrors updateTaskIfVersion via conditional UPDATE.
--  * Scheduler: pg_cron every minute POSTs the worker (documented
--    Supabase pattern) which calls materializeSchedules().

CREATE TABLE IF NOT EXISTS agent_tasks (
  id TEXT PRIMARY KEY,
  user_id UUID NOT NULL,
  type TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL,
  scheduled_at TIMESTAMPTZ NOT NULL,
  idempotency_key TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  version INTEGER NOT NULL DEFAULT 1,
  lease_owner TEXT,
  lease_expires_at TIMESTAMPTZ,
  checkpoint_json JSONB NOT NULL DEFAULT '{"steps":{}}'::jsonb,
  result_json JSONB,
  error TEXT,
  approval_id TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE(user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_tasks_status_sched ON agent_tasks(status, scheduled_at);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  user_id UUID NOT NULL,
  bridge_id TEXT,
  tool_name TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL,
  decided_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  task_id TEXT,
  bridge_id TEXT,
  detail_json JSONB
);
CREATE INDEX IF NOT EXISTS idx_audit_task ON audit_logs(task_id, at);

CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  label TEXT NOT NULL,
  hint TEXT NOT NULL,
  nonce_b64 TEXT NOT NULL,
  ciphertext_b64 TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_creds_owner ON credentials(owner_kind, owner_id);

CREATE TABLE IF NOT EXISTS mcp_bridges (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  trust_tier TEXT NOT NULL DEFAULT 'L0_unverified',
  auth_kind TEXT NOT NULL DEFAULT 'none',
  credential_id TEXT,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  status TEXT NOT NULL DEFAULT 'pending_test',
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_permissions (
  bridge_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  risk_class TEXT NOT NULL DEFAULT 'draft',
  PRIMARY KEY (bridge_id, tool_name)
);

CREATE TABLE IF NOT EXISTS discovery_cache (
  bridge_id TEXT PRIMARY KEY,
  discovery_json JSONB NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_schedules (
  id TEXT PRIMARY KEY,
  user_id UUID NOT NULL,
  type TEXT NOT NULL,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  interval_ms BIGINT NOT NULL,
  next_slot_at TIMESTAMPTZ NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE IF NOT EXISTS usage_counters (
  user_id UUID NOT NULL,
  day TEXT NOT NULL,
  tokens BIGINT NOT NULL DEFAULT 0,
  cost_micros BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

-- Workflows, immutable versions, executions (Phase 4 cloud binding).
CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  head_version_id TEXT,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_versions (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT 'user',
  label TEXT,
  graph_json JSONB NOT NULL,
  hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_versions_workflow ON workflow_versions(workflow_id, created_at);

CREATE TABLE IF NOT EXISTS executions (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  graph_hash TEXT NOT NULL,
  owner TEXT NOT NULL DEFAULT 'cloud',
  status TEXT NOT NULL,
  task_id TEXT,
  trigger_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  state_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_json JSONB,
  error_json JSONB,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_executions_workflow ON executions(workflow_id, created_at);
CREATE INDEX IF NOT EXISTS idx_executions_status ON executions(status, created_at);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  specialty TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  provider_id TEXT NOT NULL,
  model TEXT,
  tool_allowlist_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  budget_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  memory_scope TEXT NOT NULL DEFAULT 'task',
  credential_id TEXT,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_memory (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json JSONB,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_owner ON agent_memory(scope, owner_id, agent_id);

-- RLS (owner-scoped; the worker uses service_role but must still scope
-- every query by user_id — RLS is defense in depth, not the only guard):
ALTER TABLE agent_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_tasks FORCE ROW LEVEL SECURITY;
CREATE POLICY agent_tasks_owner ON agent_tasks
  USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());
-- (Apply the same ENABLE+FORCE+owner policy pattern to approvals,
--  credentials, mcp_bridges, tool_permissions, discovery_cache,
--  agent_schedules, usage_counters, workflows, workflow_versions,
--  executions; audit_logs: SELECT+INSERT only.)
