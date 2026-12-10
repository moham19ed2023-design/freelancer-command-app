// Provider-neutral contracts for the user-owned cloud agent core.
// These shapes are the Phase-0 agreement every adapter (in-memory test,
// Cloudflare D1/Queues, Supabase Postgres/pgmq later) must satisfy.
// No platform APIs (Workers, Deno, Node) are used in core modules:
// crypto, hashing, time, DNS and fetch are injected adapters.

export const TASK_STATUSES = [
  "queued", "running", "waiting_approval", "paused",
  "succeeded", "failed", "cancelled", "dead_letter",
];

export const RISK_CLASSES = ["read", "draft", "sensitive"];

export const TRUST_TIERS = ["L0_unverified", "L1_community", "L2_reviewed", "L3_signed"];

export const CREDENTIAL_KINDS = ["ai", "mcp_oauth", "mcp_key"];

// Generalized credential model (Phase 9). Legacy ownerKinds (ai, mcp,
// mcp_oauth, plugin, trigger, oauth_pending, ...) remain valid rows;
// new writes additionally carry provider/scope/expiry/status/version
// metadata in metaJson (a JSON column) so old stores keep working.
export const CREDENTIAL_TYPES = [
  "api_key", "oauth_access_token", "oauth_refresh_token", "oauth_client_secret",
  "webhook_signing_secret", "service_credential", "custom",
];
export const CREDENTIAL_STATUSES = ["active", "expired", "revoked"];

/**
 * Repository interface every store adapter implements (all async):
 *  insertTask(task)                 - throws UniqueViolation on (user_id,idempotency_key)
 *  getTask(id) -> task|null
 *  listTasks({status, limit}) -> task[]            (oldest scheduled first)
 *  updateTaskIfVersion(id, expectedVersion, patch) -> updated task|null (null = fencing lost)
 *  insertApproval(a) / getApproval(id) / updateApproval(id, patch)
 *  appendAudit(entry)               - append-only; updates/deletes must throw
 *  listAudit({taskId, limit})
 *  putCredential(row) / getCredential(id) / listCredentials(ownerKind, ownerId) / deleteCredential(id)
 *  (rows may carry metaJson with providerId/type/scope/expiresAt/status/version/rotation metadata)
 *  putBridge(b) / getBridge(id) / listBridges() / deleteBridge(id)
 *  putToolPermission(row) / listToolPermissions(bridgeId) / deleteToolPermissions(bridgeId)
 *  putDiscovery(bridgeId, discovery) / getDiscovery(bridgeId)
 *  putSchedule(s) / listDueSchedules(nowIso) / markScheduleMaterialized(id, nextSlotIso)
 *  addUsage(userId, day, {tokens, costMicros}) / getUsage(userId, day)
 *  putWorkflow(w) / getWorkflow(id) / listWorkflows()
 *  putWorkflowVersion(v)  - immutable; duplicate version id must throw
 *  getWorkflowVersion(workflowId, versionId) / listWorkflowVersions(workflowId) (newest first)
 *  putExecution(e) / getExecution(id) / listExecutions({workflowId, limit})
 *  updateExecutionIfVersion(id, expectedVersion, patch) -> updated|null (fencing, like tasks)
 *  putAgent(a) / getAgent(id) / listAgents() / deleteAgent(id) (cascades agent memory)
 *  putAgentMemory(e) / getAgentMemory(id) / listAgentMemory({scope,ownerId,agentId})
 *  deleteAgentMemory(id) / clearAgentMemory(agentId)
 *  putPluginInstall(rec) / getPluginInstall(id) / listPluginInstalls() / deletePluginInstall(id) (cascades plugin credentials)
 *  putPluginRepo(r) / getPluginRepo(id) / listPluginRepos() / deletePluginRepo(id)
 *  insertEvent(e) (UNIQUE user_id+idempotency_key) / getEvent(id) / updateEvent(id, patch) / listEvents({userId,type,limit})
 *  putTrigger(t) / getTrigger(id) / listTriggers({userId,type,workflowId,limit}) / deleteTrigger(id) (cascades trigger credentials)
 *  getTriggerByWebhookSlug(slug)
 *
 * Crypto adapter interface (async):
 *  encrypt(plaintextUtf8, keyVersion) -> { nonceB64, ciphertextB64 }
 *  decrypt({nonceB64, ciphertextB64}, keyVersion) -> plaintextUtf8
 *
 * Hash adapter: async sha256Hex(utf8) -> hex string
 *
 * MCP transport interface (per bridge):
 *  initialize() -> { protocolVersion, capabilities, serverInfo }
 *  listTools() -> [{name, description, inputSchema}]
 *  listResources() -> [{uri, name, mimeType}]
 *  listPrompts() -> [{name, description}]
 *  callTool(name, args) -> { content: [{type,text}], isError? }
 *  close()
 */

export class UniqueViolation extends Error {
  constructor(message) { super(message); this.name = "UniqueViolation"; }
}
export class FencedError extends Error {
  constructor(message) { super(message || "stale worker fencing version"); this.name = "FencedError"; }
}
export class SsrfError extends Error {
  constructor(message) { super(message); this.name = "SsrfError"; }
}
export class NotFoundError extends Error {
  constructor(message) { super(message); this.name = "NotFoundError"; }
}
