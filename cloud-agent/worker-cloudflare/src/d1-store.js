// Cloudflare D1 repository adapter implementing the Phase-0 repository
// interface (see cloud-agent/core/contracts.js) with SQLite dialect.
// Single-tenant by deployment: no user_id scoping is needed inside one
// user's account, but user_id columns are kept for schema parity with
// the Supabase adapter.
import { UniqueViolation, NotFoundError } from "../../core/contracts.js";

function js(v) { return v == null ? null : JSON.stringify(v); }
function pj(v) { return v == null ? null : JSON.parse(v); }
function b(v) { return v ? 1 : 0; }

function taskRow(t) {
  return [t.id, t.userId, t.type, js(t.payload || {}), t.status, t.scheduledAt, t.idempotencyKey,
    t.attempts || 0, t.maxAttempts || 3, t.version || 1, t.leaseOwner || null, t.leaseExpiresAt || null,
    js(t.checkpoint || { steps: {} }), js(t.result ?? null), t.error || null, t.approvalId || null, t.createdAt, t.updatedAt];
}
function rowTask(r) {
  if (!r) return null;
  return {
    id: r.id, userId: r.user_id, type: r.type, payload: pj(r.payload_json), status: r.status,
    scheduledAt: r.scheduled_at, idempotencyKey: r.idempotency_key, attempts: r.attempts,
    maxAttempts: r.max_attempts, version: r.version, leaseOwner: r.lease_owner,
    leaseExpiresAt: r.lease_expires_at, checkpoint: pj(r.checkpoint_json), result: pj(r.result_json),
    error: r.error, approvalId: r.approval_id, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
const TASK_COLS = "id,user_id,type,payload_json,status,scheduled_at,idempotency_key,attempts,max_attempts,version,lease_owner,lease_expires_at,checkpoint_json,result_json,error,approval_id,created_at,updated_at";

export class D1Store {
  constructor(db) { if (!db) throw new Error("D1Store requires a D1 binding"); this.db = db; }
  stmt(sql, ...args) { return this.db.prepare(sql).bind(...args); }

  async insertTask(task) {
    try {
      await this.stmt(`INSERT INTO agent_tasks (${TASK_COLS}) VALUES (${"?, ".repeat(18).slice(0, -2)})`, ...taskRow(task)).run();
    } catch (e) {
      if (/unique|constraint/i.test(String(e && e.message))) throw new UniqueViolation("duplicate task/idempotency key");
      throw e;
    }
    return this.getTask(task.id);
  }
  async getTask(id) { return rowTask(await this.stmt(`SELECT ${TASK_COLS} FROM agent_tasks WHERE id=?`, id).first()); }
  async listTasks({ status, limit = 50 } = {}) {
    const sql = status
      ? `SELECT ${TASK_COLS} FROM agent_tasks WHERE status=? ORDER BY scheduled_at LIMIT ?`
      : `SELECT ${TASK_COLS} FROM agent_tasks ORDER BY scheduled_at LIMIT ?`;
    const res = await (status ? this.stmt(sql, status, limit) : this.stmt(sql, limit)).all();
    return (res.results || []).map(rowTask);
  }
  async updateTaskIfVersion(id, expectedVersion, patch) {
    const cur = await this.getTask(id);
    if (!cur || cur.version !== expectedVersion) return null;
    const next = { ...cur, ...patch, version: cur.version + 1, updatedAt: patch.updatedAt || cur.updatedAt };
    const r = await this.stmt(
      `UPDATE agent_tasks SET payload_json=?,status=?,scheduled_at=?,attempts=?,max_attempts=?,version=?,lease_owner=?,lease_expires_at=?,checkpoint_json=?,result_json=?,error=?,approval_id=?,updated_at=? WHERE id=? AND version=?`,
      js(next.payload || {}), next.status, next.scheduledAt, next.attempts, next.maxAttempts, next.version,
      next.leaseOwner, next.leaseExpiresAt, js(next.checkpoint || { steps: {} }), js(next.result ?? null),
      next.error, next.approvalId, next.updatedAt, id, expectedVersion).run();
    if (!r || !r.meta || r.meta.changes !== 1) return null;
    return next;
  }

  async insertApproval(a) {
    await this.stmt(`INSERT INTO approvals (id,user_id,bridge_id,tool_name,payload_hash,status,expires_at,created_at,decided_at,trigger_id,task_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      a.id, a.userId, a.bridgeId || null, a.toolName, a.payloadHash, a.status, a.expiresAt || null, a.createdAt, a.decidedAt || null, a.triggerId || null, a.taskId || null).run();
    return this.getApproval(a.id);
  }
  async getApproval(id) {
    const r = await this.stmt(`SELECT id,user_id,bridge_id,tool_name,payload_hash,status,expires_at,created_at,decided_at FROM approvals WHERE id=?`, id).first();
    return r ? { id: r.id, userId: r.user_id, bridgeId: r.bridge_id, toolName: r.tool_name, payloadHash: r.payload_hash, status: r.status, expiresAt: r.expires_at, createdAt: r.created_at, decidedAt: r.decided_at, triggerId: r.trigger_id || null, taskId: r.task_id || null } : null;
  }
  async updateApproval(id, patch) {
    const cur = await this.getApproval(id);
    if (!cur) throw new NotFoundError("approval not found");
    const next = { ...cur, ...patch };
    await this.stmt(`UPDATE approvals SET status=?,decided_at=? WHERE id=?`, next.status, next.decidedAt || null, id).run();
    return next;
  }

  async appendAudit(e) {
    await this.stmt(`INSERT INTO audit_logs (id,at,actor,action,task_id,bridge_id,detail_json) VALUES (?,?,?,?,?,?,?)`,
      e.id, e.at, e.actor, e.action, e.taskId || null, e.bridgeId || null, js(e.detail ?? null)).run();
    return e;
  }
  async updateAudit() { throw new Error("audit_log is append-only"); }
  async deleteAudit() { throw new Error("audit_log is append-only"); }
  async listAudit({ taskId, limit = 100 } = {}) {
    const res = await (taskId
      ? this.stmt(`SELECT * FROM audit_logs WHERE task_id=? ORDER BY at LIMIT ?`, taskId, limit)
      : this.stmt(`SELECT * FROM audit_logs ORDER BY at LIMIT ?`, limit)).all();
    return (res.results || []).map((r) => ({ id: r.id, at: r.at, actor: r.actor, action: r.action, taskId: r.task_id, bridgeId: r.bridge_id, detail: pj(r.detail_json) }));
  }

  async putCredential(c) {
    const metaJson = c.metaJson || (c.meta ? JSON.stringify(c.meta) : "{}");
    await this.stmt(`INSERT INTO credentials (id,owner_kind,owner_id,label,hint,nonce_b64,ciphertext_b64,key_version,created_at,meta_json) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET label=excluded.label,hint=excluded.hint,nonce_b64=excluded.nonce_b64,ciphertext_b64=excluded.ciphertext_b64,key_version=excluded.key_version,meta_json=excluded.meta_json`,
      c.id, c.ownerKind, c.ownerId, c.label, c.hint, c.nonceB64, c.ciphertextB64, c.keyVersion, c.createdAt, metaJson).run();
    return this.getCredential(c.id);
  }
  async getCredential(id) {
    const r = await this.stmt(`SELECT * FROM credentials WHERE id=?`, id).first();
    return r ? { id: r.id, ownerKind: r.owner_kind, ownerId: r.owner_id, label: r.label, hint: r.hint, nonceB64: r.nonce_b64, ciphertextB64: r.ciphertext_b64, keyVersion: r.key_version, createdAt: r.created_at, metaJson: r.meta_json || "{}", meta: (() => { try { return JSON.parse(r.meta_json || "{}"); } catch { return {}; } })() } : null;
  }
  async listCredentials(ownerKind, ownerId) {
    const res = await (ownerId
      ? this.stmt(`SELECT * FROM credentials WHERE owner_kind=? AND owner_id=?`, ownerKind, ownerId)
      : this.stmt(`SELECT * FROM credentials WHERE owner_kind=?`, ownerKind)).all();
    return (res.results || []).map((r) => ({ id: r.id, ownerKind: r.owner_kind, ownerId: r.owner_id, label: r.label, hint: r.hint, nonceB64: r.nonce_b64, ciphertextB64: r.ciphertext_b64, keyVersion: r.key_version, createdAt: r.created_at, metaJson: r.meta_json || "{}", meta: (() => { try { return JSON.parse(r.meta_json || "{}"); } catch { return {}; } })() }));
  }
  async deleteCredential(id) { await this.stmt(`DELETE FROM credentials WHERE id=?`, id).run(); }

  async putBridge(br) {
    await this.stmt(`INSERT INTO mcp_bridges (id,name,url,trust_tier,auth_kind,credential_id,enabled,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,url=excluded.url,trust_tier=excluded.trust_tier,auth_kind=excluded.auth_kind,credential_id=excluded.credential_id,enabled=excluded.enabled,status=excluded.status,updated_at=excluded.updated_at`,
      br.id, br.name, br.url, br.trustTier, br.authKind, br.credentialId || null, b(br.enabled), br.status, br.createdAt, br.updatedAt).run();
    return this.getBridge(br.id);
  }
  async getBridge(id) {
    const r = await this.stmt(`SELECT * FROM mcp_bridges WHERE id=?`, id).first();
    return r ? { id: r.id, name: r.name, url: r.url, trustTier: r.trust_tier, authKind: r.auth_kind, credentialId: r.credential_id, enabled: !!r.enabled, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at } : null;
  }
  async listBridges() {
    const res = await this.stmt(`SELECT * FROM mcp_bridges`).all();
    return (res.results || []).map((r) => ({ id: r.id, name: r.name, url: r.url, trustTier: r.trust_tier, authKind: r.auth_kind, credentialId: r.credential_id, enabled: !!r.enabled, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at }));
  }
  async deleteBridge(id) {
    await this.stmt(`DELETE FROM credentials WHERE owner_kind='mcp' AND owner_id=?`, id).run();
    await this.stmt(`DELETE FROM tool_permissions WHERE bridge_id=?`, id).run();
    await this.stmt(`DELETE FROM discovery_cache WHERE bridge_id=?`, id).run();
    await this.stmt(`DELETE FROM mcp_bridges WHERE id=?`, id).run();
  }
  async putToolPermission(p) {
    await this.stmt(`INSERT INTO tool_permissions (bridge_id,tool_name,enabled,risk_class) VALUES (?,?,?,?)
      ON CONFLICT(bridge_id,tool_name) DO UPDATE SET enabled=excluded.enabled,risk_class=excluded.risk_class`,
      p.bridgeId, p.toolName, b(p.enabled), p.riskClass).run();
    return p;
  }
  async listToolPermissions(bridgeId) {
    const res = await this.stmt(`SELECT * FROM tool_permissions WHERE bridge_id=?`, bridgeId).all();
    return (res.results || []).map((r) => ({ bridgeId: r.bridge_id, toolName: r.tool_name, enabled: !!r.enabled, riskClass: r.risk_class }));
  }
  async deleteToolPermissions(bridgeId) { await this.stmt(`DELETE FROM tool_permissions WHERE bridge_id=?`, bridgeId).run(); }
  async putDiscovery(bridgeId, discovery) {
    await this.stmt(`INSERT INTO discovery_cache (bridge_id,discovery_json,fetched_at) VALUES (?,?,?)
      ON CONFLICT(bridge_id) DO UPDATE SET discovery_json=excluded.discovery_json,fetched_at=excluded.fetched_at`,
      bridgeId, js(discovery), discovery.fetchedAt).run();
    return discovery;
  }
  async getDiscovery(bridgeId) {
    const r = await this.stmt(`SELECT discovery_json FROM discovery_cache WHERE bridge_id=?`, bridgeId).first();
    return r ? pj(r.discovery_json) : null;
  }
  async putSchedule(s) {
    await this.stmt(`INSERT INTO agent_schedules (id,user_id,type,payload_json,interval_ms,next_slot_at,enabled) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET type=excluded.type,payload_json=excluded.payload_json,interval_ms=excluded.interval_ms,next_slot_at=excluded.next_slot_at,enabled=excluded.enabled`,
      s.id, s.userId, s.type, js(s.payload || {}), s.intervalMs, s.nextSlotAt, b(s.enabled)).run();
    return s;
  }
  async listDueSchedules(nowIso) {
    const res = await this.stmt(`SELECT * FROM agent_schedules WHERE enabled=1 AND next_slot_at<=?`, nowIso).all();
    return (res.results || []).map((r) => ({ id: r.id, userId: r.user_id, type: r.type, payload: pj(r.payload_json), intervalMs: r.interval_ms, nextSlotAt: r.next_slot_at, enabled: !!r.enabled }));
  }
  async markScheduleMaterialized(id, nextSlotIso) {
    await this.stmt(`UPDATE agent_schedules SET next_slot_at=? WHERE id=?`, nextSlotIso, id).run();
  }
  async addUsage(userId, day, { tokens = 0, costMicros = 0 } = {}) {
    await this.stmt(`INSERT INTO usage_counters (user_id,day,tokens,cost_micros) VALUES (?,?,?,?)
      ON CONFLICT(user_id,day) DO UPDATE SET tokens=tokens+excluded.tokens,cost_micros=cost_micros+excluded.cost_micros`,
      userId, day, tokens, costMicros).run();
    return this.getUsage(userId, day);
  }
  async getUsage(userId, day) {
    const r = await this.stmt(`SELECT tokens,cost_micros FROM usage_counters WHERE user_id=? AND day=?`, userId, day).first();
    return r ? { tokens: r.tokens, costMicros: r.cost_micros } : { tokens: 0, costMicros: 0 };
  }

  /* --- Workflows / versions / executions (Phase 4) --- */
  async putWorkflow(w) {
    await this.stmt(`INSERT INTO workflows (id,name,head_version_id,created_at,updated_at) VALUES (?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,head_version_id=excluded.head_version_id,updated_at=excluded.updated_at`,
      w.id, w.name, w.headVersionId || null, w.createdAt, w.updatedAt).run();
    return this.getWorkflow(w.id);
  }
  async getWorkflow(id) {
    const r = await this.stmt(`SELECT * FROM workflows WHERE id=?`, id).first();
    return r ? { id: r.id, name: r.name, headVersionId: r.head_version_id, createdAt: r.created_at, updatedAt: r.updated_at } : null;
  }
  async listWorkflows() {
    const res = await this.stmt(`SELECT * FROM workflows ORDER BY created_at`).all();
    return (res.results || []).map((r) => ({ id: r.id, name: r.name, headVersionId: r.head_version_id, createdAt: r.created_at, updatedAt: r.updated_at }));
  }
  async putWorkflowVersion(v) {
    try {
      await this.stmt(`INSERT INTO workflow_versions (id,workflow_id,author,label,graph_json,hash,created_at) VALUES (?,?,?,?,?,?,?)`,
        v.id, v.workflowId, v.author || "user", v.label || null, js(v.graph), v.hash, v.createdAt).run();
    } catch (e) {
      if (/unique|constraint/i.test(String(e && e.message))) throw new UniqueViolation("workflow versions are immutable");
      throw e;
    }
    return this.getWorkflowVersion(v.workflowId, v.id);
  }
  async getWorkflowVersion(workflowId, versionId) {
    const r = await this.stmt(`SELECT * FROM workflow_versions WHERE workflow_id=? AND id=?`, workflowId, versionId).first();
    return r ? { id: r.id, workflowId: r.workflow_id, author: r.author, label: r.label, graph: pj(r.graph_json), hash: r.hash, createdAt: r.created_at } : null;
  }
  async listWorkflowVersions(workflowId) {
    const res = await this.stmt(`SELECT * FROM workflow_versions WHERE workflow_id=? ORDER BY created_at DESC, rowid DESC`, workflowId).all();
    return (res.results || []).map((r) => ({ id: r.id, workflowId: r.workflow_id, author: r.author, label: r.label, graph: pj(r.graph_json), hash: r.hash, createdAt: r.created_at }));
  }
  async putExecution(e) {
    try {
      await this.stmt(`INSERT INTO executions (id,workflow_id,version_id,graph_hash,owner,status,task_id,trigger_json,state_json,result_json,error_json,version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        e.id, e.workflowId, e.versionId, e.graphHash, e.owner, e.status, e.taskId || null,
        js(e.trigger || {}), js(e.state), js(e.result ?? null), js(e.error ?? null), e.version || 1, e.createdAt, e.updatedAt).run();
    } catch (err) {
      if (/unique|constraint/i.test(String(err && err.message))) throw new UniqueViolation("duplicate execution id");
      throw err;
    }
    return this.getExecution(e.id);
  }
  _rowExecution(r) {
    return r ? {
      id: r.id, workflowId: r.workflow_id, versionId: r.version_id, graphHash: r.graph_hash,
      owner: r.owner, status: r.status, taskId: r.task_id, trigger: pj(r.trigger_json),
      state: pj(r.state_json), result: pj(r.result_json), error: pj(r.error_json),
      version: r.version, createdAt: r.created_at, updatedAt: r.updated_at,
    } : null;
  }
  async getExecution(id) {
    return this._rowExecution(await this.stmt(`SELECT * FROM executions WHERE id=?`, id).first());
  }
  async listExecutions({ workflowId, limit = 50 } = {}) {
    const res = await (workflowId
      ? this.stmt(`SELECT * FROM executions WHERE workflow_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?`, workflowId, limit)
      : this.stmt(`SELECT * FROM executions ORDER BY created_at DESC, rowid DESC LIMIT ?`, limit)).all();
    return (res.results || []).map((r) => this._rowExecution(r));
  }
  async updateExecutionIfVersion(id, expectedVersion, patch) {
    const cur = await this.getExecution(id);
    if (!cur || cur.version !== expectedVersion) return null;
    const next = { ...cur, ...patch, version: cur.version + 1, updatedAt: patch.updatedAt || cur.updatedAt };
    const r = await this.stmt(
      `UPDATE executions SET workflow_id=?,version_id=?,graph_hash=?,owner=?,status=?,task_id=?,trigger_json=?,state_json=?,result_json=?,error_json=?,version=?,updated_at=? WHERE id=? AND version=?`,
      next.workflowId, next.versionId, next.graphHash, next.owner, next.status, next.taskId || null,
      js(next.trigger || {}), js(next.state), js(next.result ?? null), js(next.error ?? null),
      next.version, next.updatedAt, id, expectedVersion).run();
    if (!r || !r.meta || r.meta.changes !== 1) return null;
    return next;
  }

  /* --- Agents + scoped memory (Phase 5) --- */
  _rowAgent(r) {
    return r ? {
      id: r.id, name: r.name, role: r.role, specialty: r.specialty, description: r.description || "",
      providerId: r.provider_id, model: r.model || null, toolAllowlist: pj(r.tool_allowlist_json) || [],
      budget: pj(r.budget_json) || {}, memoryScope: r.memory_scope, credentialId: r.credential_id || null,
      enabled: !!r.enabled, createdAt: r.created_at, updatedAt: r.updated_at,
    } : null;
  }
  async putAgent(a) {
    await this.stmt(`INSERT INTO agents (id,name,role,specialty,description,provider_id,model,tool_allowlist_json,budget_json,memory_scope,credential_id,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,role=excluded.role,specialty=excluded.specialty,description=excluded.description,provider_id=excluded.provider_id,model=excluded.model,tool_allowlist_json=excluded.tool_allowlist_json,budget_json=excluded.budget_json,memory_scope=excluded.memory_scope,credential_id=excluded.credential_id,enabled=excluded.enabled,updated_at=excluded.updated_at`,
      a.id, a.name, a.role || a.specialty || "", a.specialty, a.description || "", a.providerId, a.model || null,
      js(a.toolAllowlist || []), js(a.budget || {}), a.memoryScope || "task", a.credentialId || null,
      b(a.enabled !== false), a.createdAt, a.updatedAt).run();
    return this.getAgent(a.id);
  }
  async getAgent(id) { return this._rowAgent(await this.stmt(`SELECT * FROM agents WHERE id=?`, id).first()); }
  async listAgents() {
    const res = await this.stmt(`SELECT * FROM agents ORDER BY created_at`).all();
    return (res.results || []).map((r) => this._rowAgent(r));
  }
  async deleteAgent(id) {
    await this.stmt(`DELETE FROM agent_memory WHERE agent_id=?`, id).run();
    await this.stmt(`DELETE FROM agents WHERE id=?`, id).run();
  }
  _rowMemory(r) {
    return r ? { id: r.id, scope: r.scope, ownerId: r.owner_id, agentId: r.agent_id, key: r.key, value: pj(r.value_json), createdAt: r.created_at, updatedAt: r.updated_at } : null;
  }
  async putAgentMemory(e) {
    await this.stmt(`INSERT INTO agent_memory (id,scope,owner_id,agent_id,key,value_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at`,
      e.id, e.scope, e.ownerId, e.agentId, e.key, js(e.value ?? null), e.createdAt, e.updatedAt).run();
    return this.getAgentMemory(e.id);
  }
  async getAgentMemory(id) { return this._rowMemory(await this.stmt(`SELECT * FROM agent_memory WHERE id=?`, id).first()); }
  async listAgentMemory({ scope, ownerId, agentId } = {}) {
    const conds = [], args = [];
    if (scope) { conds.push("scope=?"); args.push(scope); }
    if (ownerId) { conds.push("owner_id=?"); args.push(ownerId); }
    if (agentId) { conds.push("agent_id=?"); args.push(agentId); }
    const where = conds.length ? " WHERE " + conds.join(" AND ") : "";
    const res = await this.stmt(`SELECT * FROM agent_memory${where} ORDER BY updated_at`, ...args).all();
    return (res.results || []).map((r) => this._rowMemory(r));
  }
  async deleteAgentMemory(id) { await this.stmt(`DELETE FROM agent_memory WHERE id=?`, id).run(); }
  async clearAgentMemory(agentId) { await this.stmt(`DELETE FROM agent_memory WHERE agent_id=?`, agentId).run(); }

  /* --- Plugins (Phase 7): installs persist for rehydrate on restart --- */
  _rowPluginInstall(r) {
    return r ? {
      id: r.id, manifest: pj(r.manifest_json) || {}, version: r.version,
      enabled: !!r.enabled, grantedPermissions: pj(r.permissions_json) || [],
      signatureStatus: r.signature_status, signer: r.signer || null,
      status: r.status, bridgeIds: pj(r.bridge_ids_json) || [],
      nodeTypes: pj(r.node_types_json) || [], history: pj(r.history_json) || [],
      installedAt: r.installed_at, updatedAt: r.updated_at,
    } : null;
  }
  async putPluginInstall(rec) {
    await this.stmt(`INSERT INTO plugin_installs (id,manifest_json,version,enabled,permissions_json,signature_status,signer,status,bridge_ids_json,node_types_json,history_json,installed_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET manifest_json=excluded.manifest_json,version=excluded.version,enabled=excluded.enabled,permissions_json=excluded.permissions_json,signature_status=excluded.signature_status,signer=excluded.signer,status=excluded.status,bridge_ids_json=excluded.bridge_ids_json,node_types_json=excluded.node_types_json,history_json=excluded.history_json,updated_at=excluded.updated_at`,
      rec.id, js(rec.manifest || {}), rec.version, b(rec.enabled !== false), js(rec.grantedPermissions || []),
      rec.signatureStatus || "unsigned", rec.signer || null, rec.status || "installed",
      js(rec.bridgeIds || []), js(rec.nodeTypes || []), js(rec.history || []), rec.installedAt, rec.updatedAt).run();
    return this.getPluginInstall(rec.id);
  }
  async getPluginInstall(id) { return this._rowPluginInstall(await this.stmt(`SELECT * FROM plugin_installs WHERE id=?`, id).first()); }
  async listPluginInstalls() {
    const res = await this.stmt(`SELECT * FROM plugin_installs ORDER BY installed_at`).all();
    return (res.results || []).map((r) => this._rowPluginInstall(r));
  }
  async deletePluginInstall(id) {
    await this.stmt(`DELETE FROM credentials WHERE owner_kind='plugin' AND owner_id=?`, id).run();
    await this.stmt(`DELETE FROM plugin_installs WHERE id=?`, id).run();
  }
  _rowPluginRepo(r) {
    return r ? { id: r.id, name: r.name, url: r.url, trustTier: r.trust_tier, createdAt: r.created_at, updatedAt: r.updated_at } : null;
  }
  async putPluginRepo(r) {
    await this.stmt(`INSERT INTO plugin_repos (id,name,url,trust_tier,created_at,updated_at) VALUES (?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,url=excluded.url,trust_tier=excluded.trust_tier,updated_at=excluded.updated_at`,
      r.id, r.name, r.url, r.trustTier || "L0_unverified", r.createdAt, r.updatedAt).run();
    return this.getPluginRepo(r.id);
  }
  async getPluginRepo(id) { return this._rowPluginRepo(await this.stmt(`SELECT * FROM plugin_repos WHERE id=?`, id).first()); }
  async listPluginRepos() {
    const res = await this.stmt(`SELECT * FROM plugin_repos ORDER BY created_at`).all();
    return (res.results || []).map((r) => this._rowPluginRepo(r));
  }
  async deletePluginRepo(id) { await this.stmt(`DELETE FROM plugin_repos WHERE id=?`, id).run(); }
  /* --- Events + Triggers (Phase 8) --- */
  _rowEvent(r) {
    return r ? {
      id: r.id, userId: r.user_id, type: r.type, source: r.source,
      idempotencyKey: r.idempotency_key || null,
      occurredAt: r.occurred_at, receivedAt: r.received_at, late: !!r.late,
      status: r.status, payload: pj(r.payload_json) || {},
      triggerIds: pj(r.trigger_ids_json) || [], routeTaskIds: pj(r.route_task_ids_json) || [],
      attempts: r.attempts || 0, error: r.error || null,
      version: r.version || 1, createdAt: r.created_at, updatedAt: r.updated_at,
    } : null;
  }
  async insertEvent(e) {
    try {
      await this.stmt(`INSERT INTO events (id,user_id,type,source,idempotency_key,occurred_at,received_at,late,status,payload_json,trigger_ids_json,route_task_ids_json,attempts,error,version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        e.id, e.userId, e.type, e.source || "local", e.idempotencyKey || null, e.occurredAt, e.receivedAt,
        b(!!e.late), e.status || "received", js(e.payload || {}), js(e.triggerIds || []), js(e.routeTaskIds || []),
        e.attempts || 0, e.error || null, e.version || 1, e.createdAt, e.updatedAt).run();
    } catch (err) {
      if (/unique|constraint/i.test(String(err && err.message))) throw new UniqueViolation("duplicate event idempotency key");
      throw err;
    }
    return this.getEvent(e.id);
  }
  async getEvent(id) { return this._rowEvent(await this.stmt(`SELECT * FROM events WHERE id=?`, id).first()); }
  async updateEvent(id, patch) {
    const cur = await this.getEvent(id);
    if (!cur) throw new NotFoundError("event not found");
    const next = { ...cur, ...patch, id: cur.id };
    await this.stmt(`UPDATE events SET status=?,trigger_ids_json=?,route_task_ids_json=?,attempts=?,error=?,updated_at=? WHERE id=?`,
      next.status, js(next.triggerIds || []), js(next.routeTaskIds || []), next.attempts || 0, next.error || null, next.updatedAt, id).run();
    return this.getEvent(id);
  }
  async listEvents({ userId, type, limit = 500 } = {}) {
    const conds = [], args = [];
    if (userId) { conds.push("user_id=?"); args.push(userId); }
    if (type) { conds.push("type=?"); args.push(type); }
    const where = conds.length ? " WHERE " + conds.join(" AND ") : "";
    const res = await this.stmt(`SELECT * FROM events${where} ORDER BY created_at, rowid LIMIT ?`, ...args, limit).all();
    return (res.results || []).map((r) => this._rowEvent(r));
  }
  _rowTrigger(r) {
    return r ? {
      id: r.id, userId: r.user_id, type: r.type, name: r.name, workflowId: r.workflow_id, nodeId: r.node_id || null,
      enabled: !!r.enabled, config: pj(r.config_json) || {}, filter: pj(r.filter_json) || {},
      riskClass: r.risk_class, retryPolicy: pj(r.retry_policy_json) || { maxAttempts: 3 },
      state: pj(r.state_json) || {}, webhookSlug: r.webhook_slug || null, webhookSecretRef: r.webhook_secret_ref || null,
      version: r.version || 1, createdAt: r.created_at, updatedAt: r.updated_at,
    } : null;
  }
  async putTrigger(t) {
    await this.stmt(`INSERT INTO triggers (id,user_id,type,name,workflow_id,node_id,enabled,config_json,filter_json,risk_class,retry_policy_json,state_json,webhook_slug,webhook_secret_ref,version,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,workflow_id=excluded.workflow_id,node_id=excluded.node_id,enabled=excluded.enabled,config_json=excluded.config_json,filter_json=excluded.filter_json,risk_class=excluded.risk_class,retry_policy_json=excluded.retry_policy_json,state_json=excluded.state_json,webhook_slug=excluded.webhook_slug,webhook_secret_ref=excluded.webhook_secret_ref,version=excluded.version,updated_at=excluded.updated_at`,
      t.id, t.userId, t.type, t.name || t.type, t.workflowId, t.nodeId || null, b(t.enabled !== false),
      js(t.config || {}), js(t.filter || {}), t.riskClass || "read", js(t.retryPolicy || { maxAttempts: 3 }),
      js(t.state || {}), t.webhookSlug || null, t.webhookSecretRef || null, t.version || 1, t.createdAt, t.updatedAt).run();
    return this.getTrigger(t.id);
  }
  async getTrigger(id) { return this._rowTrigger(await this.stmt(`SELECT * FROM triggers WHERE id=?`, id).first()); }
  async listTriggers({ userId, type, workflowId, limit = 500 } = {}) {
    const conds = [], args = [];
    if (userId) { conds.push("user_id=?"); args.push(userId); }
    if (type) { conds.push("type=?"); args.push(type); }
    if (workflowId) { conds.push("workflow_id=?"); args.push(workflowId); }
    const where = conds.length ? " WHERE " + conds.join(" AND ") : "";
    const res = await this.stmt(`SELECT * FROM triggers${where} ORDER BY created_at LIMIT ?`, ...args, limit).all();
    return (res.results || []).map((r) => this._rowTrigger(r));
  }
  async getTriggerByWebhookSlug(slug) {
    if (!slug) return null;
    return this._rowTrigger(await this.stmt(`SELECT * FROM triggers WHERE webhook_slug=?`, slug).first());
  }
  async deleteTrigger(id) {
    await this.stmt(`DELETE FROM credentials WHERE owner_kind='trigger' AND owner_id=?`, id).run();
    await this.stmt(`DELETE FROM triggers WHERE id=?`, id).run();
  }
}
