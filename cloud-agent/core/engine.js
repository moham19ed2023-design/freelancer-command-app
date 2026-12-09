// Workflow Engine (M2): a checkpointed interpreter riding on the
// Phase-0 TaskService. One execution = one task; every node run is one
// checkpointed step. Execution state is persisted after every step
// (fencing on both the task version and the execution version), so a
// resumed run never re-executes a completed node and a zombie worker
// can neither advance nor complete a stale execution.
import { FencedError, NotFoundError } from "./contracts.js";
import { evaluateExpression, evalTemplate, isTruthy } from "./expressions.js";
import { clone, newId } from "./util.js";
import { createWorkflowService, validateWorkflow, IntegrityError } from "./workflows.js";
import { appendAudit } from "./tasks.js";

export const HARD_MAX_STEPS = 10000;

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

function builtinHandlers() {
  const passthrough = ({ item }) => ({ item, port: "main" });
  return new Map([
    ["trigger.manual", passthrough],
    ["trigger.schedule", passthrough],
    ["trigger.webhook", passthrough],
    ["util.passthrough", passthrough],
    ["flow.set", ({ item, vars, evaluate, node }) => {
      const assignments = (node.parameters && node.parameters.assignments) || {};
      for (const [key, expr] of Object.entries(assignments)) {
        const value = typeof expr === "string" ? evaluate(expr) : expr;
        vars[key] = value;
        item.json[key] = value;
      }
      return { item, port: "main" };
    }],
    ["flow.filter", ({ item, evaluate, node }) => {
      const ok = isTruthy(evaluate((node.parameters || {}).expression || "true"));
      return { item, port: ok ? "main" : "false" };
    }],
    ["flow.condition", ({ item, evaluate, node }) => {
      const ok = isTruthy(evaluate((node.parameters || {}).expression || "false"));
      return { item, port: ok ? "true" : "false" };
    }],
    ["util.throw", ({ node }) => {
      throw new Error((node.parameters && node.parameters.message) || "node failed");
    }],
  ]);
}

export function createWorkflowEngine({ store, taskService, hashFn, now = () => new Date().toISOString() }) {
  if (!store || !taskService || typeof hashFn !== "function") throw new Error("engine requires store, taskService and hashFn");
  const workflows = createWorkflowService({ store, hashFn, now });
  const handlers = builtinHandlers();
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

  function stepOnce(graph, rawState) {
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

    if (node.type === "flow.loop") {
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
        state.nodeResults[node.id] = { json: { index: 0, count }, port: count === 0 ? "done" : "loop" };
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
      // Continuation arrival through the body's back-edge.
      top.index += 1;
      state.nodeResults[node.id] = { json: { index: top.index, count: top.count }, port: top.index < top.count ? "loop" : "done" };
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

    const handler = handlers.get(node.type);
    const attemptKey = "node:" + node.id + "@" + iterationKey(state);
    if (!handler) {
      const e = new Error("unknown node type: " + node.type); e.code = "unknown_node_type";
      return handleNodeError(state, graph, node, record, e, attemptKey);
    }
    let out;
    try {
      out = handler({
        node, item: state.item, vars: state.vars,
        loop: scopeFor(state).loop, evaluate,
        evalTemplate: (s) => evalTemplate(s, scopeFor(state)),
        nodeResults: state.nodeResults,
      });
    } catch (e) {
      return handleNodeError(state, graph, node, record, e, attemptKey);
    }
    if (out && out.item) state.item = out.item;
    const port = (out && out.port) || "main";
    state.nodeResults[node.id] = { json: clone(state.item.json), port };
    delete state.nodeAttempts[attemptKey];
    state.stepIndex += 1;
    record.port = port;
    const target = connectionsTo(graph, node.id, port);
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

  const engine = {
    workflows,
    validateWorkflow,
    registerNodeHandler(type, fn) { handlers.set(type, fn); },
    createWorkflow: (args) => workflows.createWorkflow(args),
    saveNewVersion: (id, graph, opts) => workflows.saveNewVersion(id, graph, opts),
    restoreVersion: (id, versionId, opts) => workflows.restoreVersion(id, versionId, opts),
    listVersions: (id) => workflows.listVersions(id),

    async createExecution({ workflowId, owner = "local", triggerInput = {}, triggerType = "manual" }) {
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
          stepIndex: 0, lastError: null,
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
      let steps = 0;
      while (steps < maxSteps) {
        const step = stepOnce(graph, current.state);
        const patch = { state: step.state };
        if (step.outcome === "done") { patch.status = "succeeded"; patch.result = step.result; }
        if (step.outcome === "failed") { patch.status = "failed"; patch.error = step.executionError; }
        current = await persistExecution(current, patch);
        steps++;
        const cp = await taskService.checkpoint(current.taskId, taskClaimedVersion, "exec-step:" + step.state.stepIndex, { nodeId: step.record.nodeId, outcome: step.outcome });
        if (!cp.skipped && cp.task) taskClaimedVersion = cp.task.version;
        if (step.outcome === "done" || step.outcome === "failed") {
          await taskService.complete(current.taskId, taskClaimedVersion, { executionId: current.id, outcome: step.outcome });
          await appendAudit(store, { actor: "agent", action: step.outcome === "done" ? "execution.succeeded" : "execution.failed", taskId: current.taskId, detail: { executionId: current.id, workflowId: current.workflowId } }, { now: isoNow });
          return current;
        }
      }
      const hb = await taskService.heartbeat(current.taskId, taskClaimedVersion, 30);
      void hb;
      return current; // still running; resumable by a later claim
    },

    async runExecution(executionId, { workerId = "local", leaseSeconds = 30, maxSteps = HARD_MAX_STEPS } = {}) {
      const auth = await this.claimExecution(executionId, { workerId, leaseSeconds });
      if (!auth) return getExecutionOrThrow(executionId);
      return this.runClaimed(auth, { maxSteps });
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
