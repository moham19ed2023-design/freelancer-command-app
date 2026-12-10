// In-memory repository adapter. This is the Phase-0 reference adapter:
// it defines the exact semantics every real adapter (D1, Postgres) must
// reproduce — unique idempotency keys, conditional fencing updates,
// append-only audit, cascade deletes for bridges.
import { UniqueViolation, NotFoundError } from "./contracts.js";
import { clone } from "./util.js";

export class InMemoryStore {
  constructor() {
    this.tasks = new Map();
    this.taskIdem = new Set();
    this.approvals = new Map();
    this.audit = [];
    this.credentials = new Map();
    this.bridges = new Map();
    this.toolPermissions = new Map(); // bridgeId -> Map(toolName -> row)
    this.discoveries = new Map();
    this.schedules = new Map();
    this.usage = new Map(); // userId|day -> {tokens, costMicros}
    this.workflows = new Map();
    this.workflowVersions = new Map(); // workflowId|versionId -> snapshot (immutable)
    this.executions = new Map();
    this.agents = new Map();
    this.agentMemory = new Map();
    this.pluginInstalls = new Map();
    this.pluginRepos = new Map();
    this.events = new Map();
    this.eventIdem = new Set();
    this.triggers = new Map();
  }

  async putWorkflow(w) { this.workflows.set(w.id, clone(w)); return clone(w); }
  async getWorkflow(id) { return clone(this.workflows.get(id) || null); }
  async listWorkflows() { return [...this.workflows.values()].map(clone); }
  async putWorkflowVersion(v) {
    const key = v.workflowId + "|" + v.id;
    if (this.workflowVersions.has(key)) throw new UniqueViolation("workflow versions are immutable");
    this.workflowVersions.set(key, clone(v));
    return clone(v);
  }
  async getWorkflowVersion(workflowId, versionId) {
    return clone(this.workflowVersions.get(workflowId + "|" + versionId) || null);
  }
  async listWorkflowVersions(workflowId) {
    return [...this.workflowVersions.values()]
      .filter((v) => v.workflowId === workflowId)
      .map((v, i) => [v, i])
      .sort((a, b2) => String(b2[0].createdAt).localeCompare(String(a[0].createdAt)) || b2[1] - a[1])
      .map(([v]) => clone(v));
  }
  async putExecution(e) {
    if (this.executions.has(e.id)) throw new UniqueViolation("duplicate execution id");
    this.executions.set(e.id, clone(e));
    return clone(e);
  }
  async getExecution(id) { return clone(this.executions.get(id) || null); }
  async listExecutions({ workflowId, limit = 50 } = {}) {
    return [...this.executions.values()]
      .filter((e) => !workflowId || e.workflowId === workflowId)
      .map((e, i) => [e, i])
      .sort((a, b2) => String(b2[0].createdAt).localeCompare(String(a[0].createdAt)) || b2[1] - a[1])
      .slice(0, limit).map(([e]) => clone(e));
  }
  async updateExecutionIfVersion(id, expectedVersion, patch) {
    const cur = this.executions.get(id);
    if (!cur || cur.version !== expectedVersion) return null;
    const next = Object.assign({}, cur, patch, { version: cur.version + 1, updatedAt: patch.updatedAt || cur.updatedAt });
    this.executions.set(id, next);
    return clone(next);
  }

  async insertTask(task) {
    const key = task.userId + "|" + task.idempotencyKey;
    if (this.taskIdem.has(key)) throw new UniqueViolation("duplicate idempotency key");
    if (this.tasks.has(task.id)) throw new UniqueViolation("duplicate task id");
    this.taskIdem.add(key);
    this.tasks.set(task.id, clone(task));
    return clone(task);
  }
  async getTask(id) { return clone(this.tasks.get(id) || null); }
  async listTasks({ status, limit = 50 } = {}) {
    const rows = [...this.tasks.values()]
      .filter((t) => !status || t.status === status)
      .sort((a, b) => String(a.scheduledAt).localeCompare(String(b.scheduledAt)));
    return rows.slice(0, limit).map(clone);
  }
  async updateTaskIfVersion(id, expectedVersion, patch) {
    const cur = this.tasks.get(id);
    if (!cur || cur.version !== expectedVersion) return null;
    const next = Object.assign({}, cur, patch, { version: cur.version + 1, updatedAt: patch.updatedAt || cur.updatedAt });
    this.tasks.set(id, next);
    return clone(next);
  }
  async insertApproval(a) { this.approvals.set(a.id, clone(a)); return clone(a); }
  async getApproval(id) { return clone(this.approvals.get(id) || null); }
  async updateApproval(id, patch) {
    const cur = this.approvals.get(id);
    if (!cur) throw new NotFoundError("approval not found");
    const next = Object.assign({}, cur, patch);
    this.approvals.set(id, next);
    return clone(next);
  }
  async appendAudit(entry) { this.audit.push(clone(entry)); return clone(entry); }
  async updateAudit() { throw new Error("audit_log is append-only"); }
  async deleteAudit() { throw new Error("audit_log is append-only"); }
  async listAudit({ taskId, limit = 100 } = {}) {
    return this.audit.filter((e) => !taskId || e.taskId === taskId).slice(0, limit).map(clone);
  }
  async putCredential(row) { this.credentials.set(row.id, clone(row)); return clone(row); }
  async getCredential(id) { return clone(this.credentials.get(id) || null); }
  async listCredentials(ownerKind, ownerId) {
    return [...this.credentials.values()]
      .filter((c) => c.ownerKind === ownerKind && (!ownerId || c.ownerId === ownerId))
      .map(clone);
  }
  async deleteCredential(id) { this.credentials.delete(id); }
  async putBridge(b) { this.bridges.set(b.id, clone(b)); return clone(b); }
  async getBridge(id) { return clone(this.bridges.get(id) || null); }
  async listBridges() { return [...this.bridges.values()].map(clone); }
  async deleteBridge(id) {
    this.bridges.delete(id);
    this.toolPermissions.delete(id);
    this.discoveries.delete(id);
    for (const [cid, c] of [...this.credentials.entries()]) {
      if (c.ownerKind === "mcp" && c.ownerId === id) this.credentials.delete(cid);
    }
  }
  async putToolPermission(row) {
    if (!this.toolPermissions.has(row.bridgeId)) this.toolPermissions.set(row.bridgeId, new Map());
    this.toolPermissions.get(row.bridgeId).set(row.toolName, clone(row));
    return clone(row);
  }
  async listToolPermissions(bridgeId) {
    const m = this.toolPermissions.get(bridgeId);
    return m ? [...m.values()].map(clone) : [];
  }
  async deleteToolPermissions(bridgeId) { this.toolPermissions.delete(bridgeId); }
  async putDiscovery(bridgeId, discovery) { this.discoveries.set(bridgeId, clone(discovery)); return clone(discovery); }
  async getDiscovery(bridgeId) { return clone(this.discoveries.get(bridgeId) || null); }
  async putSchedule(s) { this.schedules.set(s.id, clone(s)); return clone(s); }
  async listDueSchedules(nowIso) {
    return [...this.schedules.values()]
      .filter((s) => s.enabled && String(s.nextSlotAt) <= String(nowIso))
      .map(clone);
  }
  async markScheduleMaterialized(id, nextSlotIso) {
    const s = this.schedules.get(id);
    if (!s) throw new NotFoundError("schedule not found");
    s.nextSlotAt = nextSlotIso;
    return clone(s);
  }
  async addUsage(userId, day, { tokens = 0, costMicros = 0 } = {}) {
    const k = userId + "|" + day;
    const cur = this.usage.get(k) || { tokens: 0, costMicros: 0 };
    cur.tokens += tokens; cur.costMicros += costMicros;
    this.usage.set(k, cur);
    return { ...cur };
  }
  async getUsage(userId, day) {
    return { ...(this.usage.get(userId + "|" + day) || { tokens: 0, costMicros: 0 }) };
  }
  async putAgent(a) { this.agents.set(a.id, clone(a)); return clone(a); }
  async getAgent(id) { return clone(this.agents.get(id) || null); }
  async listAgents() { return [...this.agents.values()].map(clone); }
  async deleteAgent(id) {
    this.agents.delete(id);
    for (const [mid, m] of [...this.agentMemory.entries()]) if (m.agentId === id) this.agentMemory.delete(mid);
  }
  async putAgentMemory(e) { this.agentMemory.set(e.id, clone(e)); return clone(e); }
  async getAgentMemory(id) { return clone(this.agentMemory.get(id) || null); }
  async listAgentMemory({ scope, ownerId, agentId } = {}) {
    return [...this.agentMemory.values()]
      .filter((m) => (!scope || m.scope === scope) && (!ownerId || m.ownerId === ownerId) && (!agentId || m.agentId === agentId))
      .map(clone);
  }
  async deleteAgentMemory(id) { this.agentMemory.delete(id); }
  async clearAgentMemory(agentId) {
    for (const [mid, m] of [...this.agentMemory.entries()]) if (m.agentId === agentId) this.agentMemory.delete(mid);
  }
  async putPluginInstall(r) { this.pluginInstalls.set(r.id, clone(r)); return clone(r); }
  async getPluginInstall(id) { return clone(this.pluginInstalls.get(id) || null); }
  async listPluginInstalls() { return [...this.pluginInstalls.values()].map(clone); }
  async deletePluginInstall(id) {
    this.pluginInstalls.delete(id);
    for (const [cid, c] of [...this.credentials.entries()]) if (c.ownerKind === "plugin" && c.ownerId === id) this.credentials.delete(cid);
  }
  async insertEvent(e) {
    if (e.idempotencyKey) {
      const k = e.userId + "|" + e.idempotencyKey;
      if (this.eventIdem.has(k)) throw new UniqueViolation("duplicate event idempotency key");
      this.eventIdem.add(k);
    }
    this.events.set(e.id, clone(e)); return clone(e);
  }
  async getEvent(id) { return clone(this.events.get(id) || null); }
  async updateEvent(id, patch) {
    const cur = this.events.get(id);
    if (!cur) throw new NotFoundError("event not found");
    const next = { ...cur, ...clone(patch), id: cur.id };
    this.events.set(id, next); return clone(next);
  }
  async listEvents({ userId, type, limit = 500 } = {}) {
    return [...this.events.values()]
      .filter((e) => (!userId || e.userId === userId) && (!type || e.type === type))
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .slice(0, limit).map(clone);
  }
  async putTrigger(t) { this.triggers.set(t.id, clone(t)); return clone(t); }
  async getTrigger(id) { return clone(this.triggers.get(id) || null); }
  async listTriggers({ userId, type, workflowId, limit = 500 } = {}) {
    return [...this.triggers.values()]
      .filter((t) => (!userId || t.userId === userId) && (!type || t.type === type) && (!workflowId || t.workflowId === workflowId))
      .slice(0, limit).map(clone);
  }
  async getTriggerByWebhookSlug(slug) {
    if (!slug) return null;
    return clone([...this.triggers.values()].find((t) => t.webhookSlug === slug) || null) || null;
  }
  async deleteTrigger(id) {
    this.triggers.delete(id);
    for (const [cid, c] of [...this.credentials.entries()]) if (c.ownerKind === "trigger" && c.ownerId === id) this.credentials.delete(cid);
  }
  async putPluginRepo(r) { this.pluginRepos.set(r.id, clone(r)); return clone(r); }
  async getPluginRepo(id) { return clone(this.pluginRepos.get(id) || null); }
  async listPluginRepos() { return [...this.pluginRepos.values()].map(clone); }
  async deletePluginRepo(id) { this.pluginRepos.delete(id); }
}
