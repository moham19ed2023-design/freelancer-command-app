// Workflow Engine (M2): a checkpointed interpreter riding on the
// Phase-0 TaskService. One execution = one task; every node run is one
// checkpointed step. Execution state is persisted after every step
// (fencing on both the task version and the execution version), so a
// resumed run never re-executes a completed node and a zombie worker
// can neither advance nor complete a stale execution.
//
// Node types come from the extensible registry (nodes-builtin.js is the
// Phase-2 catalog). flow.loop / flow.wait / logic.approve are engine-
// special control flow; everything else goes through registry handlers
// with parameter-schema validation, output-port validation, and
// external-output redaction.
import { FencedError, NotFoundError } from "./contracts.js";
import { evaluateExpression, evalTemplate, isTruthy } from "./expressions.js";
import { clone, newId, stableStringify } from "./util.js";
import { createWorkflowService, validateWorkflow, IntegrityError, ValidationError, setCustomTriggerTypes } from "./workflows.js";
import { appendAudit } from "./tasks.js";
import { createNodeRegistry, validateNodeParams, isPortAllowed } from "./nodes-registry.js";
import { registerBuiltinNodes } from "./nodes-builtin.js";
import { redactValue, redactSecrets } from "./redact.js";

export const HARD_MAX_STEPS = 10000;
export const MAX_WAIT_MS = 7 * 24 * 3600 * 1000;

function connectionsTo(graph, nodeId, port) {
  const groups = graph.connections && graph.connections[nodeId] && graph.connections[nodeId][port];
  const first = groups && groups[0] && groups[0][0];
  return first ? first.node : null;
}
function incomingIds(graph) {
  const incoming = new Set();
  for (const ports of Object.values(graph.connections || {})) {
    for (const groups of Object.values(ports || {})) {
      for (const g of groups || []) for (const t of g || []) incoming.add(t.node);
    }
  }
  return incoming;
}
export function findStartNode(graph) {
  const incoming = incomingIds(graph);
  const triggers = (graph.nodes || []).filter((n) => String(n.type || "").startsWith("trigger."));
  const starts = triggers.filter((n) => !incoming.has(n.id));
  return starts[0] || triggers[0] || (graph.nodes || [])[0] || null;
}

export function createWorkflowEngine({ onExecutionFinished = null, store, taskService, hashFn, now = () => new Date().toISOString(), nodeRegistry = null, financeHost = null, notifySenders = {}, pollTransportFactory = null, agentRuntime = null, agentSupervisor = null, mcpGateway = null, pluginRegistry = null }) {
  if (!store || !taskService || typeof hashFn !== "function") throw new Error("engine requires store, taskService and hashFn");
  const workflows = createWorkflowService({ store, hashFn, now });
  const registry = nodeRegistry || createNodeRegistry();
  registerBuiltinNodes(registry, { financeHost, notifySenders, pollTransportFactory, mcpGateway });
  const refreshTriggerTypes = () => setCustomTriggerTypes(registry.list().filter((p) => p.isTrigger).map((p) => p.type));
  refreshTriggerTypes();
  if (agentRuntime) {
    registry.registerIfAbsent("agent.run", {
      description: "Run a specialist agent with the current item as context.",
      riskClass: "draft", ports: ["main", "error"],
      parameters: {
        agentIdExpression: { type: "string", required: true },
        contextExpression: { type: "string" },
      },
      handler: async ({ item, node, evaluate }) => {
        const agentId = evaluate(node.parameters.agentIdExpression);
        const context = node.parameters.contextExpression ? evaluate(node.parameters.contextExpression) : item.json;
        const res = await agentRuntime.runAgent({ agentId, context: (context && typeof context === "object") ? context : { value: context } });
        if (res.status === "needs_approval") { const e = new Error("agent needs approval: " + res.toolName); e.code = "agent_needs_approval"; throw e; }
        if (res.status !== "succeeded") { const e = new Error("agent failed: " + res.status); e.code = "agent_failed"; throw e; }
        item.json = { ...item.json, agentResult: { agentId, status: res.status, text: res.text, usage: res.usage } };
        return { item, port: "main" };
      },
    });
  }
  if (agentSupervisor) {
    registry.registerIfAbsent("agent.supervisor", {
      description: "Run the supervisor: plan, delegate to specialists, synthesize.",
      riskClass: "draft", ports: ["main", "error"],
      parameters: { requestExpression: { type: "string", required: true } },
      handler: async ({ item, node, evaluate }) => {
        const request = String(evaluate(node.parameters.requestExpression) || "");
        const res = await agentSupervisor.planAndDelegate({ request });
        if (res.status === "needs_approval") { const e = new Error("supervisor needs approval"); e.code = "agent_needs_approval"; throw e; }
        if (res.status !== "succeeded") { const e = new Error("supervisor failed: " + res.status); e.code = "agent_failed"; throw e; }
        item.json = { ...item.json, supervisorResult: { status: res.status, text: res.text, assignments: res.assignments.map((a) => a.agentId) } };
        return { item, port: "main" };
      },
    });
  }
  const isoNow = () => now();

  function scopeFor(state) {
    const nodeScope = {};
    for (const [id, r] of Object.entries(state.nodeResults || {})) nodeScope[id] = { json: r.json || {} };
    const top = state.loopStack && state.loopStack.length ? state.loopStack[state.loopStack.length - 1] : null;
    return { json: state.item.json, vars: state.vars, node: nodeScope, loop: top ? { index: top.index, count: top.count, nodeId: top.nodeId } : null };
  }
  function iterationKey(state) {
    return (state.loopStack || []).map((l) => l.nodeId + ":" + l.index).join(",") || "root";
  }

  function handleNodeError(state, graph, node, record, error, attemptKey) {
    const attempts = (state.nodeAttempts[attemptKey] || 0) + 1;
    state.nodeAttempts[attemptKey] = attempts;
    record.error = String((error && error.message) || error);
    record.attempt = attempts;
    record.code = (error && error.code) || null;
    const maxRetries = (node.parameters && node.parameters.retryMaxAttempts) || 0;
    if (attempts <= maxRetries) {
      state.stepIndex += 1;
      return { state, record, outcome: "retry" };
    }
    delete state.nodeAttempts[attemptKey];
    state.lastError = { nodeId: node.id, message: record.error, code: record.code };
    state.stepIndex += 1;
    const errorTarget = connectionsTo(graph, node.id, "error");
    if (errorTarget) {
      state.currentNodeId = errorTarget;
      record.routedTo = errorTarget;
      return { state, record, outcome: "next" };
    }
    return { state, record, outcome: "failed", executionError: { nodeId: node.id, message: record.error, code: record.code } };
  }

  async function stepLoopNode(state, graph, node, record, evaluate) {
    const top = state.loopStack[state.loopStack.length - 1];
    const continuing = top && top.nodeId === node.id;
    if (!continuing) {
      let count;
      try {
        count = evaluate((node.parameters || {}).countExpression || "0");
      } catch (e) {
        return handleNodeError(state, graph, node, record, e, "loop:" + node.id + ":init");
      }
      const maxIter = (node.parameters && node.parameters.maxIterations != null) ? node.parameters.maxIterations : 100;
      if (!Number.isInteger(count) || count < 0) {
        const e = new Error("loop count must be a non-negative integer"); e.code = "invalid_loop_count";
        return handleNodeError(state, graph, node, record, e, "loop:" + node.id + ":init");
      }
      if (count > maxIter) {
        const e = new Error("loop count " + count + " exceeds maxIterations " + maxIter); e.code = "loop_limit_exceeded";
        return handleNodeError(state, graph, node, record, e, "loop:" + node.id + ":init");
      }
      state.loopStack.push({ nodeId: node.id, index: 0, count });
      state.nodeResults[node.id] = { json: { index: 0, count }, vars: clone(state.vars), port: count === 0 ? "done" : "loop" };
      state.stepIndex += 1;
      if (count === 0) {
        state.loopStack.pop();
        const done = connectionsTo(graph, node.id, "done");
        if (!done) return { state, record, outcome: "done", result: { item: state.item, vars: state.vars } };
        state.currentNodeId = done;
        return { state, record, outcome: "next" };
      }
      const body = connectionsTo(graph, node.id, "loop");
      if (!body) return { state, record, outcome: "done", result: { item: state.item, vars: state.vars } };
      state.currentNodeId = body;
      return { state, record, outcome: "next" };
    }
    top.index += 1;
    state.nodeResults[node.id] = { json: { index: top.index, count: top.count }, vars: clone(state.vars), port: top.index < top.count ? "loop" : "done" };
    state.stepIndex += 1;
    if (top.index < top.count) {
      const body = connectionsTo(graph, node.id, "loop");
      if (!body) return { state, record, outcome: "done", result: { item: state.item, vars: state.vars } };
      state.currentNodeId = body;
      return { state, record, outcome: "next" };
    }
    state.loopStack.pop();
    const done = connectionsTo(graph, node.id, "done");
    if (!done) return { state, record, outcome: "done", result: { item: state.item, vars: state.vars } };
    state.currentNodeId = done;
    return { state, record, outcome: "next" };
  }

  function stepWaitNode(state, graph, node, record) {
    if (!state.waitUntil) {
      const dur = node.parameters && node.parameters.durationMs;
      if (!Number.isInteger(dur) || dur < 0 || dur > MAX_WAIT_MS) {
        const e = new Error("flow.wait durationMs must be an integer 0.." + MAX_WAIT_MS); e.code = "invalid_params";
        return handleNodeError(state, graph, node, record, e, "node:" + node.id);
      }
      state.waitUntil = new Date(Date.parse(isoNow()) + dur).toISOString();
      state.stepIndex += 1;
      record.waitUntil = state.waitUntil;
      return { state, record, outcome: "waiting" };
    }
    if (Date.parse(state.waitUntil) > Date.parse(isoNow())) {
      return { state, record, outcome: "waiting" };
    }
    state.waitUntil = null;
    state.nodeResults[node.id] = { json: clone(state.item.json), vars: clone(state.vars), port: "main" };
    state.stepIndex += 1;
    record.port = "main";
    const target = connectionsTo(graph, node.id, "main");
    if (!target) return { state, record, outcome: "done", result: { item: state.item, vars: state.vars } };
    state.currentNodeId = target;
    return { state, record, outcome: "next" };
  }

  async function stepApproveNode(state, graph, node, record, approvals) {
    if (!state.pendingApproval) {
      const payloadHash = await hashFn(stableStringify({ item: state.item.json, vars: state.vars }));
      const expiresInMs = (node.parameters && node.parameters.expiresInMs) || null;
      const approval = {
        id: newId("appr"), userId: "local", bridgeId: null, toolName: node.id,
        payloadHash, status: "pending",
        expiresAt: expiresInMs ? new Date(Date.parse(isoNow()) + expiresInMs).toISOString() : null,
        createdAt: isoNow(), decidedAt: null,
      };
      await store.insertApproval(approval);
      state.pendingApproval = { approvalId: approval.id, nodeId: node.id, payloadHash };
      state.stepIndex += 1;
      return { state, record, outcome: "waiting_approval", approval };
    }
    const appr = approvals && approvals[state.pendingApproval.approvalId];
    if (appr && appr.status === "approved") {
      if (appr.payloadHash !== state.pendingApproval.payloadHash) {
        const e = new Error("approval payload changed since request"); e.code = "approval_payload_changed";
        return handleNodeError(state, graph, node, record, e, "node:" + node.id);
      }
      state.pendingApproval = null;
      state.nodeResults[node.id] = { json: clone(state.item.json), vars: clone(state.vars), port: "main" };
      delete state.nodeAttempts["node:" + node.id];
      state.stepIndex += 1;
      record.port = "main";
      const target = connectionsTo(graph, node.id, "main");
      if (!target) return { state, record, outcome: "done", result: { item: state.item, vars: state.vars } };
      state.currentNodeId = target;
      return { state, record, outcome: "next" };
    }
    if (appr && appr.status === "rejected") {
      return { state, record, outcome: "failed", executionError: { nodeId: node.id, message: "approval rejected", code: "approval_rejected" } };
    }
    return { state, record, outcome: "waiting_approval" };
  }

  async function stepOnce(graph, rawState, ctx = {}) {
    const state = clone(rawState);
    state.item = state.item || { json: {} };
    state.vars = state.vars || {};
    state.loopStack = state.loopStack || [];
    state.nodeResults = state.nodeResults || {};
    state.nodeAttempts = state.nodeAttempts || {};
    const byId = new Map((graph.nodes || []).map((n) => [n.id, n]));
    const node = byId.get(state.currentNodeId);
    if (!node) {
      return { state, record: { nodeId: state.currentNodeId, error: "unknown current node" }, outcome: "failed", executionError: { nodeId: state.currentNodeId, message: "unknown current node", code: "unknown_node" } };
    }
    const record = { stepIndex: state.stepIndex, nodeId: node.id, type: node.type, at: isoNow() };
    const evaluate = (expr) => evaluateExpression(expr, scopeFor(state));

    if (node.type === "flow.loop") return stepLoopNode(state, graph, node, record, evaluate);
    if (node.type === "flow.wait") return stepWaitNode(state, graph, node, record);
    if (node.type === "logic.approve") return stepApproveNode(state, graph, node, record, ctx.approvals || {});

    const provider = registry.get(node.type);
    const attemptKey = "node:" + node.id + "@" + iterationKey(state);
    if (!provider) {
      const e = new Error("unknown node type: " + node.type); e.code = "unknown_node_type";
      return handleNodeError(state, graph, node, record, e, attemptKey);
    }
    let out;
    try {
      validateNodeParams(node, provider);
      out = await provider.handler({
        node, item: state.item, vars: state.vars,
        loop: scopeFor(state).loop, evaluate,
        evalTemplate: (s) => evalTemplate(s, scopeFor(state)),
        nodeResults: state.nodeResults, nowIso: isoNow(),
        redact: (t, secrets) => redactSecrets(t, secrets || []),
      });
    } catch (e) {
      return handleNodeError(state, graph, node, record, e, attemptKey);
    }
    if (out && out.item) state.item = out.item;
    if (out && Array.isArray(out.secrets) && out.secrets.length) {
      state.item.json = redactValue(state.item.json, out.secrets);
    } else if (provider.external && state.item && state.item.json) {
      state.item.json = redactValue(state.item.json, []);
    }
    const port = (out && out.port) || "main";
    if (!isPortAllowed(provider, port)) {
      const e = new Error("node returned undeclared output port: " + port); e.code = "invalid_output_port";
      return handleNodeError(state, graph, node, record, e, attemptKey);
    }
    state.nodeResults[node.id] = { json: clone(state.item.json), vars: clone(state.vars), port };
    delete state.nodeAttempts[attemptKey];
    state.stepIndex += 1;
    record.port = port;
    let target = connectionsTo(graph, node.id, port);
    if (!target && port.startsWith("case:")) target = connectionsTo(graph, node.id, "default");
    if (!target) {
      return { state, record, outcome: "done", result: { item: state.item, vars: state.vars } };
    }
    state.currentNodeId = target;
    return { state, record, outcome: "next" };
  }

  async function getExecutionOrThrow(id) {
    const e = await store.getExecution(id);
    if (!e) throw new NotFoundError("execution not found");
    return e;
  }
  async function persistExecution(current, patch) {
    const updated = await store.updateExecutionIfVersion(current.id, current.version, { ...patch, updatedAt: isoNow() });
    if (!updated) throw new FencedError("execution " + current.id + " fencing lost (stale worker)");
    return updated;
  }
  function assertKnownTypes(graph) {
    const unknown = [...new Set((graph.nodes || []).map((n) => n.type).filter((t) => !registry.has(t)))];
    if (unknown.length) {
      throw new ValidationError(unknown.map((t) => ({ code: "unknown_node_type", path: "$.nodes", message: "unknown node type: " + t })));
    }
  }

  const engine = {
    workflows,
    validateWorkflow,
    registry,
    registerNodeHandler(type, fn) { registry.register(type, { handler: fn }); },
    registerProvider(type, provider) { registry.register(type, provider); },
    listNodeTypes() { return registry.list(); },
    async rehydratePlugins() { if (pluginRegistry) await pluginRegistry.rehydrate(); },
    async createWorkflow(args) { if (pluginRegistry) await pluginRegistry.rehydrate(); refreshTriggerTypes(); assertKnownTypes(args.graph); return workflows.createWorkflow(args); },
    async saveNewVersion(id, graph, opts) { if (pluginRegistry) await pluginRegistry.rehydrate(); refreshTriggerTypes(); assertKnownTypes(graph); return workflows.saveNewVersion(id, graph, opts); },
    restoreVersion: (id, versionId, opts) => workflows.restoreVersion(id, versionId, opts),
    listVersions: (id) => workflows.listVersions(id),

    async createExecution({ workflowId, owner = "local", triggerInput = {}, triggerType = "manual" }) {
      if (pluginRegistry) await pluginRegistry.rehydrate();
      const { version } = await workflows.getHeadVersion(workflowId);
      if (!(await workflows.verifyVersionHash(version))) throw new IntegrityError("head version hash mismatch");
      const graph = version.graph;
      const start = findStartNode(graph);
      if (!start) throw new IntegrityError("workflow has no start node");
      const at = isoNow();
      const execution = {
        id: newId("exec"), workflowId, versionId: version.id, graphHash: version.hash,
        owner, status: "queued", taskId: null,
        trigger: { type: triggerType, input: clone(triggerInput), at },
        state: {
          currentNodeId: start.id, item: { json: clone(triggerInput || {}) }, vars: {},
          loopStack: [], completedSteps: [], nodeResults: {}, nodeAttempts: {},
          stepIndex: 0, lastError: null, waitUntil: null, pendingApproval: null,
        },
        result: null, error: null, version: 1, createdAt: at, updatedAt: at,
      };
      const saved = await store.putExecution(execution);
      const { task } = await taskService.enqueue({
        userId: "local", type: "workflow.execute",
        payload: { executionId: saved.id }, idempotencyKey: "exec:" + saved.id,
      });
      const linked = await store.updateExecutionIfVersion(saved.id, saved.version, { taskId: task.id });
      await appendAudit(store, { actor: "user", action: "execution.created", taskId: task.id, detail: { executionId: saved.id, workflowId, versionId: version.id, owner } }, { now: isoNow });
      return linked || saved;
    },

    async claimExecution(executionId, { workerId = "local", leaseSeconds = 30 } = {}) {
      const exec = await getExecutionOrThrow(executionId);
      if (["succeeded", "failed", "cancelled"].includes(exec.status)) return null;
      if (exec.status === "waiting_approval") return null;
      const claim = await taskService.claimTask(exec.taskId, { workerId, leaseSeconds });
      if (!claim) return null;
      const updated = await store.updateExecutionIfVersion(exec.id, exec.version, { status: "running", updatedAt: isoNow() });
      if (!updated) throw new FencedError("execution claim raced");
      return { execution: updated, taskClaimedVersion: claim.claimedVersion };
    },

    async runClaimed(auth, { maxSteps = HARD_MAX_STEPS } = {}) {
      let current = auth.execution;
      let taskClaimedVersion = auth.taskClaimedVersion;
      const version = await store.getWorkflowVersion(current.workflowId, current.versionId);
      if (!version) throw new NotFoundError("execution version missing");
      if (!(await workflows.verifyVersionHash(version))) {
        const failed = await persistExecution(current, { status: "failed", error: { code: "integrity_error", message: "version hash mismatch" } });
        await taskService.complete(failed.taskId, taskClaimedVersion, { executionId: failed.id, outcome: "failed" }).catch(() => {});
        return failed;
      }
      const graph = version.graph;
      const approvals = {};
      if (current.state && current.state.pendingApproval && current.state.pendingApproval.approvalId) {
        const row = await store.getApproval(current.state.pendingApproval.approvalId);
        if (row) approvals[row.id] = row;
      }
      let steps = 0;
      while (steps < maxSteps) {
        const step = await stepOnce(graph, current.state, { approvals });
        const patch = { state: step.state };
        if (step.outcome === "done") { patch.status = "succeeded"; patch.result = step.result; }
        if (step.outcome === "failed") { patch.status = "failed"; patch.error = step.executionError; }
        if (step.outcome === "waiting_approval") patch.status = "waiting_approval";
        current = await persistExecution(current, patch);
        steps++;
        const cp = await taskService.checkpoint(current.taskId, taskClaimedVersion, "exec-step:" + step.state.stepIndex, { nodeId: step.record.nodeId, outcome: step.outcome });
        if (!cp.skipped && cp.task) taskClaimedVersion = cp.task.version;
        if (step.outcome === "waiting") {
          await taskService.heartbeat(current.taskId, taskClaimedVersion, 30).catch(() => {});
          return current;
        }
        if (step.outcome === "waiting_approval") {
          const approvalId = (step.approval && step.approval.id) || (step.state.pendingApproval && step.state.pendingApproval.approvalId);
          await taskService.pauseForApproval(current.taskId, taskClaimedVersion, approvalId);
          await appendAudit(store, { actor: "agent", action: "execution.waiting_approval", taskId: current.taskId, detail: { executionId: current.id, approvalId } }, { now: isoNow });
          return current;
        }
        if (step.outcome === "done" || step.outcome === "failed") {
          await taskService.complete(current.taskId, taskClaimedVersion, { executionId: current.id, outcome: step.outcome });
          await appendAudit(store, { actor: "agent", action: step.outcome === "done" ? "execution.succeeded" : "execution.failed", taskId: current.taskId, detail: { executionId: current.id, workflowId: current.workflowId } }, { now: isoNow });
          return current;
        }
      }
      await taskService.heartbeat(current.taskId, taskClaimedVersion, 30).catch(() => {});
      return current;
    },

    async runExecution(executionId, { workerId = "local", leaseSeconds = 30, maxSteps = HARD_MAX_STEPS } = {}) {
      const auth = await this.claimExecution(executionId, { workerId, leaseSeconds });
      if (!auth) return getExecutionOrThrow(executionId);
      const finished = await this.runClaimed(auth, { maxSteps });
      if (onExecutionFinished && ["succeeded", "failed"].includes(finished.status)) {
        try { await onExecutionFinished({ execution: finished, status: finished.status }); } catch { /* chaining must never break the run */ }
      }
      return finished;
    },

    async decideApproval(approvalId, decision) {
      const cur = await store.getApproval(approvalId);
      if (!cur) throw new NotFoundError("approval not found");
      const updated = await store.updateApproval(approvalId, { status: decision, decidedAt: isoNow() });
      await appendAudit(store, { actor: "user", action: "approval.decided", detail: { approvalId, decision, toolName: cur.toolName } }, { now: isoNow });
      return updated;
    },

    async resumeExecution(executionId) {
      const exec = await getExecutionOrThrow(executionId);
      if (exec.status !== "waiting_approval") return exec;
      const approvalId = exec.state && exec.state.pendingApproval && exec.state.pendingApproval.approvalId;
      const approval = approvalId ? await store.getApproval(approvalId) : null;
      if (!approval || approval.status === "pending") return exec;
      if (approval.status === "approved") {
        const updated = await persistExecution(exec, { status: "queued" });
        await taskService.requeue(updated.taskId);
        return updated;
      }
      const failed = await persistExecution(exec, { status: "failed", error: { code: "approval_rejected", nodeId: exec.state.currentNodeId, message: "approval rejected" } });
      const t = await store.getTask(failed.taskId);
      if (t) await taskService.complete(failed.taskId, t.version, { executionId: failed.id, outcome: "failed" }).catch(() => {});
      return failed;
    },

    async cancelExecution(executionId) {
      const exec = await getExecutionOrThrow(executionId);
      if (["succeeded", "failed", "cancelled"].includes(exec.status)) return exec;
      const updated = await persistExecution(exec, { status: "cancelled" });
      if (updated.taskId) await taskService.cancel(updated.taskId).catch(() => {});
      return updated;
    },

    getExecution: getExecutionOrThrow,
    listExecutions: (args) => store.listExecutions(args),
    stepOnce,
  };
  return engine;
}
