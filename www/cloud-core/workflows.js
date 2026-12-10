// Workflow definitions and immutable versions (M1).
// A workflow definition is a JSON graph; every save creates an
// immutable, hash-stamped version snapshot. Restore never mutates —
// it writes a new version copied from the chosen snapshot.
import { NotFoundError } from "./contracts.js";
import { parseExpression, ExpressionError } from "./expressions.js";
import { clone, newId, stableStringify } from "./util.js";

export const MAX_NODES = 200;
export const MAX_LOOP_ITERATIONS_HARD_CAP = 10000;

export class ValidationError extends Error {
  constructor(errors) {
    super("workflow validation failed: " + errors.map((e) => e.code).join(", "));
    this.name = "ValidationError";
    this.errors = errors;
  }
}
export class IntegrityError extends Error {
  constructor(message) { super(message); this.name = "IntegrityError"; }
}

function isPlain(o) { return !!o && typeof o === "object" && !Array.isArray(o); }
const SECRET_KEY_RE = /password|secret|token|api[_-]?key/i;

function scanParamsForSecrets(params, path, errors) {
  if (!params || typeof params !== "object") return;
  for (const [k, v] of Object.entries(params)) {
    if (!/ref$/i.test(k) && SECRET_KEY_RE.test(k) && typeof v === "string" && v.length > 0) {
      errors.push({ code: "credential_value_in_params", path: path + "." + k, message: "credential values must be references (node.credentials), never literals" });
    }
    if (v && typeof v === "object") scanParamsForSecrets(v, path + "." + k, errors);
  }
}

// Custom (plugin) trigger node types: types ending in ".trigger" or
// registered with isTrigger:true are treated as workflow starts too.
// The engine passes its registry's trigger-type set here.
let customTriggerTypes = new Set();
export function setCustomTriggerTypes(types) { customTriggerTypes = new Set(types || []); }
function isCustomTriggerType(type) {
  const t = String(type || "");
  return customTriggerTypes.has(t) || t.endsWith(".trigger");
}

export function validateWorkflow(graph) {
  const errors = [];
  const err = (code, path, message) => errors.push({ code, path, message });
  if (!isPlain(graph)) return { ok: false, errors: [{ code: "graph_not_object", path: "$", message: "workflow graph must be an object" }] };
  if (typeof graph.name !== "string" || !graph.name.trim()) err("missing_name", "$.name", "workflow name is required");
  const nodes = graph.nodes;
  if (!Array.isArray(nodes) || nodes.length === 0) {
    err("missing_nodes", "$.nodes", "nodes array with at least one node is required");
    return { ok: false, errors };
  }
  if (nodes.length > MAX_NODES) err("too_many_nodes", "$.nodes", "at most " + MAX_NODES + " nodes allowed");
  const byId = new Map();
  nodes.forEach((n, i) => {
    if (!isPlain(n)) { err("invalid_node", "$.nodes[" + i + "]", "node must be an object"); return; }
    if (typeof n.id !== "string" || !n.id) { err("missing_node_id", "$.nodes[" + i + "].id", "node id is required"); return; }
    if (byId.has(n.id)) err("duplicate_node_id", "$.nodes[" + i + "].id", "duplicate node id: " + n.id);
    byId.set(n.id, n);
    if (typeof n.type !== "string" || !n.type) err("missing_node_type", "$.nodes[" + i + "].type", "node type is required");
    if (n.parameters != null && !isPlain(n.parameters)) err("invalid_parameters", "$.nodes[" + i + "].parameters", "parameters must be an object");
    if (n.parameters) scanParamsForSecrets(n.parameters, "$.nodes[" + i + "].parameters", errors);
    if (n.credentials != null) {
      if (!isPlain(n.credentials)) err("invalid_credentials", "$.nodes[" + i + "].credentials", "credentials must be an object of references");
      else for (const [slot, ref] of Object.entries(n.credentials)) {
        if (!isPlain(ref) || typeof ref.ref !== "string" || !ref.ref) {
          err("invalid_credential_ref", "$.nodes[" + i + "].credentials." + slot, "credential slots must be {ref: string}");
        }
      }
    }
    // Expression-bearing parameters must all parse.
    const exprFields = [];
    if (n.parameters && typeof n.parameters.expression === "string") exprFields.push(["expression", n.parameters.expression]);
    if (n.parameters && typeof n.parameters.countExpression === "string") exprFields.push(["countExpression", n.parameters.countExpression]);
    if (n.parameters && isPlain(n.parameters.assignments)) {
      for (const [k, v] of Object.entries(n.parameters.assignments)) {
        if (typeof v === "string") exprFields.push(["assignments." + k, v]);
      }
    }
    for (const [field, expr] of exprFields) {
      try { parseExpression(expr); } catch (e) { err("invalid_expression", "$.nodes[" + i + "].parameters." + field, e.message); }
    }
    if (n.type === "flow.loop" && n.parameters && n.parameters.maxIterations != null) {
      const mi = n.parameters.maxIterations;
      if (!Number.isInteger(mi) || mi < 0 || mi > MAX_LOOP_ITERATIONS_HARD_CAP) {
        err("invalid_max_iterations", "$.nodes[" + i + "].parameters.maxIterations", "maxIterations must be an integer 0.." + MAX_LOOP_ITERATIONS_HARD_CAP);
      }
    }
  });

  const connections = isPlain(graph.connections) ? graph.connections : {};
  const adjacency = new Map([...byId.keys()].map((id) => [id, []]));
  const incoming = new Set();
  for (const [srcId, ports] of Object.entries(connections)) {
    if (!byId.has(srcId)) { err("unknown_connection_source", "$.connections." + srcId, "connection source node does not exist"); continue; }
    if (!isPlain(ports)) { err("invalid_connections", "$.connections." + srcId, "ports must be an object"); continue; }
    for (const [port, groups] of Object.entries(ports)) {
      if (!Array.isArray(groups)) { err("invalid_port_connections", "$.connections." + srcId + "." + port, "port connections must be arrays"); continue; }
      for (const group of groups) {
        if (!Array.isArray(group)) continue;
        for (const target of group) {
          const tid = target && target.node;
          if (!byId.has(tid)) { err("unknown_connection_target", "$.connections." + srcId + "." + port, "connection target does not exist: " + tid); continue; }
          if (target.type != null && target.type !== "main") err("unsupported_target_type", "$.connections." + srcId + "." + port, "only target type 'main' is supported");
          adjacency.get(srcId).push(tid);
          incoming.add(tid);
        }
      }
    }
  }

  const triggers = [...byId.values()].filter((n) => String(n.type || "").startsWith("trigger.") || isCustomTriggerType(n.type));
  if (triggers.length === 0) err("missing_trigger", "$.nodes", "workflow needs at least one trigger node");
  const starts = triggers.filter((n) => !incoming.has(n.id));
  if (triggers.length > 0 && starts.length !== 1) {
    err("ambiguous_start", "$.nodes", "exactly one trigger node may have no incoming connections (found " + starts.length + ")");
  }

  // Cycle check: cycles are legal only when a flow.loop node is in the cycle.
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map([...byId.keys()].map((id) => [id, WHITE]));
  const stack = [];
  const reported = new Set();
  const visit = (id) => {
    color.set(id, GRAY); stack.push(id);
    for (const next of adjacency.get(id) || []) {
      if (color.get(next) === GRAY) {
        const cycle = stack.slice(stack.indexOf(next)).concat(next);
        const key = [...new Set(cycle)].sort().join("|");
        if (!reported.has(key)) {
          reported.add(key);
          const hasLoop = cycle.some((cid) => byId.get(cid) && byId.get(cid).type === "flow.loop");
          if (!hasLoop) err("cycle_without_loop", "$.connections", "cycle without a flow.loop node at: " + cycle.join(" -> "));
        }
      } else if (color.get(next) === WHITE) {
        visit(next);
      }
    }
    stack.pop(); color.set(id, BLACK);
  };
  for (const id of byId.keys()) if (color.get(id) === WHITE) visit(id);

  return { ok: errors.length === 0, errors };
}

export function createWorkflowService({ store, hashFn, now = () => new Date().toISOString() }) {
  if (typeof hashFn !== "function") throw new Error("workflow service requires a hashFn adapter");
  async function snapshot(workflowId, graph, author, label) {
    const version = {
      id: newId("ver"), workflowId, author: author || "user", label: label || null,
      graph: clone(graph), hash: await hashFn(stableStringify(graph)), createdAt: now(),
    };
    await store.putWorkflowVersion(version);
    return version;
  }
  async function verifyHash(version) {
    return (await hashFn(stableStringify(version.graph))) === version.hash;
  }
  return {
    verifyVersionHash: verifyHash,
    async createWorkflow({ name, graph, author = "user", label = null }) {
      const full = { ...graph, name: name || graph.name };
      const v = validateWorkflow(full);
      if (!v.ok) throw new ValidationError(v.errors);
      const wf = { id: newId("wf"), name: full.name, createdAt: now(), updatedAt: now(), headVersionId: null };
      await store.putWorkflow(wf);
      const version = await snapshot(wf.id, full, author, label);
      const updated = await store.putWorkflow({ ...wf, headVersionId: version.id, updatedAt: now() });
      return { workflow: updated, version };
    },
    async saveNewVersion(workflowId, graph, { author = "user", label = null } = {}) {
      const wf = await store.getWorkflow(workflowId);
      if (!wf) throw new NotFoundError("workflow not found");
      const v = validateWorkflow(graph);
      if (!v.ok) throw new ValidationError(v.errors);
      const version = await snapshot(workflowId, graph, author, label);
      const updated = await store.putWorkflow({ ...wf, headVersionId: version.id, updatedAt: now() });
      return { workflow: updated, version };
    },
    async restoreVersion(workflowId, versionId, { author = "user", label = null } = {}) {
      const version = await store.getWorkflowVersion(workflowId, versionId);
      if (!version) throw new NotFoundError("workflow version not found");
      if (!(await verifyHash(version))) throw new IntegrityError("workflow version hash mismatch (tampered snapshot)");
      return this.saveNewVersion(workflowId, clone(version.graph), { author, label: label || ("restore:" + versionId) });
    },
    async listVersions(workflowId) { return store.listWorkflowVersions(workflowId); },
    async getHeadVersion(workflowId) {
      const wf = await store.getWorkflow(workflowId);
      if (!wf) throw new NotFoundError("workflow not found");
      const v = await store.getWorkflowVersion(workflowId, wf.headVersionId);
      if (!v) throw new NotFoundError("head version missing");
      return { workflow: wf, version: v };
    },
  };
}
