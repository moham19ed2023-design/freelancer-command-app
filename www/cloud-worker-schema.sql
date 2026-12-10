-- Freelancer Ledger agent schema for Cloudflare D1 (single-tenant per
---user account; applied by the setup wizard via the D1 API, Phase 1).
-- Phase 0: reference DDL only — not applied to any real account here.

CREATE TABLE IF NOT EXISTS agent_tasks (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  scheduled_at TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  version INTEGER NOT NULL DEFAULT 1,
  lease_owner TEXT,
  lease_expires_at TEXT,
  checkpoint_json TEXT NOT NULL DEFAULT '{"steps":{}}',
  result_json TEXT,
  error TEXT,
  approval_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_tasks_status_sched ON agent_tasks(status, scheduled_at);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  bridge_id TEXT,
  tool_name TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  trigger_id TEXT,
  task_id TEXT
);

-- Append-only by application contract: the store exposes no update/delete.
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  task_id TEXT,
  bridge_id TEXT,
  detail_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_task ON audit_logs(task_id, at);

CREATE TABLE IF NOT EXISTS credentials (
  id TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL,       -- ai | mcp | mcp_oauth | plugin | trigger | ...
  owner_id TEXT NOT NULL,         -- user id for ai, bridge id for mcp, plugin/trigger id otherwise
  label TEXT NOT NULL,
  hint TEXT NOT NULL,
  nonce_b64 TEXT NOT NULL,
  ciphertext_b64 TEXT NOT NULL,
  key_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_creds_owner ON credentials(owner_kind, owner_id);

CREATE TABLE IF NOT EXISTS mcp_bridges (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  trust_tier TEXT NOT NULL DEFAULT 'L0_unverified',
  auth_kind TEXT NOT NULL DEFAULT 'none',
  credential_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending_test',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_permissions (
  bridge_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  risk_class TEXT NOT NULL DEFAULT 'draft',
  PRIMARY KEY (bridge_id, tool_name)
);

CREATE TABLE IF NOT EXISTS discovery_cache (
  bridge_id TEXT PRIMARY KEY,
  discovery_json TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_schedules (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  interval_ms INTEGER NOT NULL,
  next_slot_at TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS usage_counters (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  tokens INTEGER NOT NULL DEFAULT 0,
  cost_micros INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

-- Workflows, immutable versions, executions (Phase 4 cloud binding).
-- workflow_versions rows are never updated by the application.
CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  head_version_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_versions (
  id TEXT PRIMARY KEY,
  workflow_id TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT 'user',
  label TEXT,
  graph_json TEXT NOT NULL,
  hash TEXT NOT NULL,
  created_at TEXT NOT NULL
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
  trigger_json TEXT NOT NULL DEFAULT '{}',
  state_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT,
  error_json TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_executions_workflow ON executions(workflow_id, created_at);
CREATE INDEX IF NOT EXISTS idx_executions_status ON executions(status, created_at);

-- Agents + scoped memory (Phase 5). Values are application data in the
-- user's own DB; secrets never belong in agent_memory (vault only).
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  specialty TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  provider_id TEXT NOT NULL,
  model TEXT,
  tool_allowlist_json TEXT NOT NULL DEFAULT '[]',
  budget_json TEXT NOT NULL DEFAULT '{}',
  memory_scope TEXT NOT NULL DEFAULT 'task',
  credential_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_memory (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_owner ON agent_memory(scope, owner_id, agent_id);

-- Plugins (Phase 7). Installs persist so enabled plugin nodes can be
-- re-registered after a restart. Plugin credentials live in the
-- credentials table with owner_kind='plugin' (vault-encrypted).
CREATE TABLE IF NOT EXISTS plugin_installs (
  id TEXT PRIMARY KEY,
  manifest_json TEXT NOT NULL,
  version TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  permissions_json TEXT NOT NULL DEFAULT '[]',
  signature_status TEXT NOT NULL DEFAULT 'unsigned',
  signer TEXT,
  status TEXT NOT NULL DEFAULT 'installed',
  bridge_ids_json TEXT NOT NULL DEFAULT '[]',
  node_types_json TEXT NOT NULL DEFAULT '[]',
  history_json TEXT NOT NULL DEFAULT '[]',
  installed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plugin_repos (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  trust_tier TEXT NOT NULL DEFAULT 'L0_unverified',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Events + Triggers (Phase 8). One deployment = one user account, so
-- user_id is the deployment owner ('local' in the app) and every query
-- still scopes by it for defense in depth. Webhook secrets live only
-- in credentials (owner_kind='trigger'), never in these tables.
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'local',
  idempotency_key TEXT,
  occurred_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  late INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'received',
  payload_json TEXT NOT NULL DEFAULT '{}',
  trigger_ids_json TEXT NOT NULL DEFAULT '[]',
  route_task_ids_json TEXT NOT NULL DEFAULT '[]',
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_events_user_type ON events(user_id, type, created_at);

CREATE TABLE IF NOT EXISTS triggers (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  node_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL DEFAULT '{}',
  filter_json TEXT NOT NULL DEFAULT '{}',
  risk_class TEXT NOT NULL DEFAULT 'read',
  retry_policy_json TEXT NOT NULL DEFAULT '{"maxAttempts":3}',
  state_json TEXT NOT NULL DEFAULT '{}',
  webhook_slug TEXT,
  webhook_secret_ref TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_triggers_user ON triggers(user_id, type, workflow_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_triggers_slug ON triggers(webhook_slug);
