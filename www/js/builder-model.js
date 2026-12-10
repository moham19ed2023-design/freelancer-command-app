/* Visual builder model (Phase 3): pure graph operations over the
   neutral workflow contract, builder-draft persistence, and a
   localStorage-backed repository adapter. View state (viewport,
   selection, case ports being edited) lives OUTSIDE the graph; node
   `position` is view metadata the engine ignores.
   Classic script (no imports) so both the app and Node tests load it. */
(function (root, factory) {
  var api = factory();
  root.FCBuilderModel = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }
  function uid(prefix) { return prefix + "_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10); }
  function stableStringify(value) {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
    return "{" + Object.keys(value).sort().map((k) => JSON.stringify(k) + ":" + stableStringify(value[k])).join(",") + "}";
  }

  /* --- SHA-256 (sync, constants derived from primes at runtime) --- */
  function firstPrimes(n) {
    const primes = []; let x = 2;
    while (primes.length < n) { if (primes.every((p) => x % p !== 0)) primes.push(x); x++; }
    return primes;
  }
  const PRIMES64 = firstPrimes(64);
  const K = PRIMES64.map((p) => Math.floor((Math.cbrt(p) % 1) * 4294967296) >>> 0);
  const H0 = firstPrimes(8).map((p) => Math.floor((Math.sqrt(p) % 1) * 4294967296) >>> 0);
  function rotr(x, n) { return ((x >>> n) | (x << (32 - n))) >>> 0; }
  function sha256HexSync(input) {
    const bytes = Array.from(new TextEncoder().encode(String(input)));
    const bitLen = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    for (let i = 7; i >= 0; i--) bytes.push(Math.floor(bitLen / Math.pow(2, i * 8)) & 0xff);
    const H = H0.slice();
    const w = new Array(64);
    for (let chunk = 0; chunk < bytes.length; chunk += 64) {
      for (let t = 0; t < 16; t++) {
        const o = chunk + t * 4;
        w[t] = ((bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3]) >>> 0;
      }
      for (let t = 16; t < 64; t++) {
        const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
        const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
        w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
      }
      let [a, b, c, d, e, f, g, h] = H;
      for (let t = 0; t < 64; t++) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[t] + w[t]) >>> 0;
        const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    return H.map((x) => x.toString(16).padStart(8, "0")).join("");
  }

  /* --- Catalog helpers --- */
  function catalogNodes(catalog) {
    if (Array.isArray(catalog)) return catalog;
    if (catalog && Array.isArray(catalog.nodes)) return catalog.nodes;
    const g = typeof globalThis !== "undefined" ? globalThis.FCNodeCatalog : null;
    return g && Array.isArray(g.nodes) ? g.nodes : [];
  }
  function descriptorFor(catalog, type) {
    return catalogNodes(catalog).find((n) => n.type === type) || null;
  }
  function portAllowed(descriptor, port) {
    if (!descriptor) return true;
    const ports = descriptor.ports || ["main"];
    return ports.some((p) => p === port || (p.endsWith(":*") && port.startsWith(p.slice(0, -1))));
  }
  function defaultParameters(descriptor) {
    const out = {};
    if (!descriptor || !descriptor.parameters) return out;
    for (const [field, def] of Object.entries(descriptor.parameters)) {
      if (def.type === "enum") out[field] = (def.enum && def.enum[0]) || "";
      else if (def.type === "number" || def.type === "integer") out[field] = 0;
      else if (def.type === "boolean") out[field] = false;
      else if (def.type === "object") out[field] = {};
      else if (def.type === "array") out[field] = [];
      else out[field] = "";
    }
    return out;
  }

  /* --- Graph operations (pure; input graphs are never mutated) --- */
  function createEmptyGraph(name) {
    return {
      name: String(name || "Untitled workflow"),
      nodes: [{ id: uid("node"), type: "trigger.manual", typeVersion: 1, position: [120, 180], parameters: {} }],
      connections: {}, variables: {}, settings: {},
    };
  }
  function nodeById(graph, id) { return (graph.nodes || []).find((n) => n.id === id) || null; }
  function addNodeToGraph(graph, type, opts = {}) {
    const desc = descriptorFor(opts.catalog, type);
    const node = {
      id: opts.id || uid("node"), type, typeVersion: (desc && desc.typeVersion) || 1,
      position: opts.position || [240, 240],
      parameters: Object.assign(defaultParameters(desc), clone(opts.parameters || {})),
    };
    if (opts.disabled) node.disabled = true;
    const next = clone(graph);
    next.nodes = next.nodes || [];
    next.nodes.push(node);
    return { graph: next, node };
  }
  function removeNodeFromGraph(graph, nodeId) {
    const next = clone(graph);
    next.nodes = (next.nodes || []).filter((n) => n.id !== nodeId);
    if (next.connections) {
      delete next.connections[nodeId];
      for (const [src, ports] of Object.entries(next.connections)) {
        for (const port of Object.keys(ports)) {
          ports[port] = ports[port].map((g) => g.filter((t) => t.node !== nodeId)).filter((g) => g.length);
          if (!ports[port].length) delete ports[port];
        }
        if (!Object.keys(ports).length) delete next.connections[src];
      }
    }
    return next;
  }
  function duplicateNodeInGraph(graph, nodeId, opts = {}) {
    const src = nodeById(graph, nodeId);
    if (!src) return null;
    const copy = clone(src);
    copy.id = opts.id || uid("node");
    copy.position = Array.isArray(src.position) ? [src.position[0] + 40, src.position[1] + 40] : [240, 240];
    const next = clone(graph);
    next.nodes.push(copy);
    return { graph: next, node: copy };
  }
  function connectNodes(graph, fromId, port, toId, opts = {}) {
    if (!nodeById(graph, fromId)) return { ok: false, error: "unknown_source" };
    if (!nodeById(graph, toId)) return { ok: false, error: "unknown_target" };
    if (fromId === toId) return { ok: false, error: "self_connection" };
    const desc = descriptorFor(opts.catalog, nodeById(graph, fromId).type);
    if (desc && !portAllowed(desc, port)) return { ok: false, error: "invalid_port" };
    const next = clone(graph);
    next.connections = next.connections || {};
    next.connections[fromId] = next.connections[fromId] || {};
    const groups = next.connections[fromId][port] || [];
    const flat = groups.flatMap((g) => g.map((t) => t.node));
    if (flat.includes(toId)) return { ok: false, error: "duplicate_connection" };
    if (!groups.length) groups.push([]);
    groups[0].push({ node: toId, type: "main", index: 0 });
    next.connections[fromId][port] = groups;
    return { ok: true, graph: next };
  }
  function disconnectNodes(graph, fromId, port, toId) {
    const next = clone(graph);
    const ports = next.connections && next.connections[fromId];
    if (ports && ports[port]) {
      ports[port] = ports[port].map((g) => g.filter((t) => t.node !== toId)).filter((g) => g.length);
      if (!ports[port].length) delete ports[port];
      if (!Object.keys(ports).length) delete next.connections[fromId];
    }
    return next;
  }
  function setNodeParameter(graph, nodeId, key, value) {
    const next = clone(graph);
    const n = nodeById(next, nodeId);
    if (!n) return next;
    n.parameters = n.parameters || {};
    n.parameters[key] = clone(value);
    return next;
  }
  function setNodeDisabled(graph, nodeId, disabled) {
    const next = clone(graph);
    const n = nodeById(next, nodeId);
    if (!n) return next;
    if (disabled) n.disabled = true; else delete n.disabled;
    return next;
  }

  const SECRET_KEY_RE = /password|secret|token|api[_-]?key/i;
  function scanParams(params, path, errors) {
    if (!params || typeof params !== "object") return;
    for (const [k, v] of Object.entries(params)) {
      if (!/ref$/i.test(k) && SECRET_KEY_RE.test(k) && typeof v === "string" && v.length > 0) {
        errors.push({ code: "credential_value_in_params", path: path + "." + k, message: "credential values must be references, never literals" });
      }
      if (v && typeof v === "object") scanParams(v, path + "." + k, errors);
    }
  }

  function validateGraphForBuilder(graph, catalog) {
    const errors = [];
    const err = (code, message, nodeId) => errors.push({ code, message, nodeId: nodeId || null });
    if (!graph || typeof graph !== "object" || !Array.isArray(graph.nodes) || !graph.nodes.length) {
      return { ok: false, errors: [{ code: "missing_nodes", message: "workflow has no nodes", nodeId: null }] };
    }
    const byId = new Map();
    for (const n of graph.nodes) {
      if (!n || !n.id) { err("missing_node_id", "a node has no id"); continue; }
      if (byId.has(n.id)) err("duplicate_node_id", "duplicate node id: " + n.id, n.id);
      byId.set(n.id, n);
      const desc = descriptorFor(catalog, n.type);
      if (catalog && !desc) err("unknown_node_type", "unknown node type: " + n.type, n.id);
      if (n.parameters) scanParams(n.parameters, "$.nodes." + n.id + ".parameters", errors);
    }
    const incoming = new Set();
    const adjacency = new Map([...byId.keys()].map((id) => [id, []]));
    for (const [src, ports] of Object.entries(graph.connections || {})) {
      if (!byId.has(src)) { err("unknown_connection_source", "connection source missing: " + src, src); continue; }
      const desc = descriptorFor(catalog, byId.get(src).type);
      for (const [port, groups] of Object.entries(ports || {})) {
        if (desc && !portAllowed(desc, port)) err("invalid_port", "port '" + port + "' is not available on " + byId.get(src).type, src);
        for (const g of groups || []) for (const t of g || []) {
          if (!byId.has(t.node)) { err("unknown_connection_target", "connection target missing: " + t.node, src); continue; }
          adjacency.get(src).push(t.node);
          incoming.add(t.node);
        }
      }
    }
    const triggers = [...byId.values()].filter((n) => String(n.type || "").startsWith("trigger."));
    if (!triggers.length) err("missing_trigger", "workflow needs a trigger node");
    const starts = triggers.filter((n) => !incoming.has(n.id));
    if (triggers.length && starts.length !== 1) err("ambiguous_start", "exactly one trigger may have no incoming connection (found " + starts.length + ")");
    // Cycle check (legal only through a flow.loop node).
    const color = new Map([...byId.keys()].map((id) => [id, 0]));
    const stack = [];
    const reported = new Set();
    const visit = (id) => {
      color.set(id, 1); stack.push(id);
      for (const next of adjacency.get(id) || []) {
        if (color.get(next) === 1) {
          const cyc = stack.slice(stack.indexOf(next)).concat(next);
          const key = [...new Set(cyc)].sort().join("|");
          if (!reported.has(key)) {
            reported.add(key);
            if (!cyc.some((cid) => byId.get(cid) && byId.get(cid).type === "flow.loop")) {
              err("cycle_without_loop", "cycle without flow.loop: " + cyc.join(" -> "), cyc[0]);
            }
          }
        } else if (color.get(next) === 0) visit(next);
      }
      stack.pop(); color.set(id, 2);
    };
    for (const id of byId.keys()) if (color.get(id) === 0) visit(id);
    return { ok: errors.length === 0, errors };
  }

  /* --- Draft persistence (view state separated from the graph) --- */
  function serializeDraft({ graph, positions = {}, casePorts = {}, viewport = { x: 0, y: 0, k: 1 } }) {
    return JSON.stringify({ v: 1, graph, positions, casePorts, viewport, savedAt: Date.now() });
  }
  function parseDraft(json) {
    try {
      const d = JSON.parse(String(json));
      if (!d || d.v !== 1 || !d.graph || !Array.isArray(d.graph.nodes)) return null;
      return {
        graph: d.graph, positions: d.positions || {}, casePorts: d.casePorts || {},
        viewport: d.viewport || { x: 0, y: 0, k: 1 }, savedAt: d.savedAt || null,
      };
    } catch { return null; }
  }
  function createDraftStore(storage, key = "fcb1") {
    function loadAll() {
      try { return JSON.parse(storage.getItem(key) || "{}") || {}; } catch { return {}; }
    }
    return {
      get(workflowId) { const d = loadAll()[workflowId]; return d ? parseDraft(JSON.stringify(d)) : null; },
      save(workflowId, draft) {
        const all = loadAll();
        all[workflowId] = JSON.parse(serializeDraft(draft));
        storage.setItem(key, JSON.stringify(all));
      },
      clear(workflowId) { const all = loadAll(); delete all[workflowId]; storage.setItem(key, JSON.stringify(all)); },
    };
  }

  /* --- Full repository adapter over a synced key-value storage ---
     (localStorage in the app; fake storage in tests). Whole-blob
     load/modify/save is adequate at this app's scale. */
  function emptyDb() {
    return {
      tasks: [], approvals: [], audit: [], credentials: [], bridges: [],
      toolPermissions: [], discoveries: {}, schedules: [], usage: {},
      workflows: [], versions: [], executions: [], agents: [], agentMemory: [],
      pluginInstalls: [], pluginRepos: [], events: [], triggers: [],
    };
  }
  function createLocalStore(storage, key = "fcw1") {
    function load() {
      try { const raw = storage.getItem(key); return raw ? Object.assign(emptyDb(), JSON.parse(raw)) : emptyDb(); }
      catch { return emptyDb(); }
    }
    function save(db) { storage.setItem(key, JSON.stringify(db)); }
    function byId(list, id) { return list.find((x) => x.id === id) || null; }
    const store = {
      async insertTask(t) {
        const db = load();
        if (db.tasks.some((x) => x.userId === t.userId && x.idempotencyKey === t.idempotencyKey)) throw new Error("UNIQUE duplicate idempotency key");
        db.tasks.push(clone(t)); save(db); return clone(t);
      },
      async getTask(id) { return clone(byId(load().tasks, id)); },
      async listTasks({ status, limit = 50 } = {}) {
        return load().tasks.filter((t) => !status || t.status === status)
          .sort((a, b) => String(a.scheduledAt).localeCompare(String(b.scheduledAt))).slice(0, limit).map(clone);
      },
      async updateTaskIfVersion(id, expectedVersion, patch) {
        const db = load(); const cur = byId(db.tasks, id);
        if (!cur || cur.version !== expectedVersion) return null;
        Object.assign(cur, patch, { version: cur.version + 1, updatedAt: patch.updatedAt || cur.updatedAt });
        save(db); return clone(cur);
      },
      async insertApproval(a) { const db = load(); db.approvals.push(clone(a)); save(db); return clone(a); },
      async getApproval(id) { return clone(byId(load().approvals, id)); },
      async updateApproval(id, patch) {
        const db = load(); const cur = byId(db.approvals, id);
        if (!cur) throw new Error("approval not found");
        Object.assign(cur, patch); save(db); return clone(cur);
      },
      async appendAudit(e) { const db = load(); db.audit.push(clone(e)); save(db); return clone(e); },
      async updateAudit() { throw new Error("audit_log is append-only"); },
      async deleteAudit() { throw new Error("audit_log is append-only"); },
      async listAudit({ taskId, limit = 100 } = {}) {
        return load().audit.filter((e) => !taskId || e.taskId === taskId).slice(0, limit).map(clone);
      },
      async putCredential(c) {
        const db = load(); const i = db.credentials.findIndex((x) => x.id === c.id);
        if (i >= 0) db.credentials[i] = clone(c); else db.credentials.push(clone(c));
        save(db); return clone(c);
      },
      async getCredential(id) { return clone(byId(load().credentials, id)); },
      async listCredentials(ownerKind, ownerId) {
        return clone(load().credentials.filter((c) => c.ownerKind === ownerKind && (!ownerId || c.ownerId === ownerId)));
      },
      async deleteCredential(id) { const db = load(); db.credentials = db.credentials.filter((c) => c.id !== id); save(db); },
      async putBridge(b) {
        const db = load(); const i = db.bridges.findIndex((x) => x.id === b.id);
        if (i >= 0) db.bridges[i] = clone(b); else db.bridges.push(clone(b));
        save(db); return clone(b);
      },
      async getBridge(id) { return clone(byId(load().bridges, id)); },
      async listBridges() { return clone(load().bridges); },
      async deleteBridge(id) {
        const db = load();
        db.bridges = db.bridges.filter((x) => x.id !== id);
        db.credentials = db.credentials.filter((c) => !(c.ownerKind === "mcp" && c.ownerId === id));
        db.toolPermissions = db.toolPermissions.filter((p) => p.bridgeId !== id);
        delete db.discoveries[id];
        save(db);
      },
      async putToolPermission(p) {
        const db = load(); const i = db.toolPermissions.findIndex((x) => x.bridgeId === p.bridgeId && x.toolName === p.toolName);
        if (i >= 0) db.toolPermissions[i] = clone(p); else db.toolPermissions.push(clone(p));
        save(db); return clone(p);
      },
      async listToolPermissions(bridgeId) { return clone(load().toolPermissions.filter((p) => p.bridgeId === bridgeId)); },
      async deleteToolPermissions(bridgeId) {
        const db = load(); db.toolPermissions = db.toolPermissions.filter((p) => p.bridgeId !== bridgeId); save(db);
      },
      async putDiscovery(bridgeId, discovery) { const db = load(); db.discoveries[bridgeId] = clone(discovery); save(db); return clone(discovery); },
      async getDiscovery(bridgeId) { return clone(load().discoveries[bridgeId] || null); },
      async putSchedule(s) {
        const db = load(); const i = db.schedules.findIndex((x) => x.id === s.id);
        if (i >= 0) db.schedules[i] = clone(s); else db.schedules.push(clone(s));
        save(db); return clone(s);
      },
      async listDueSchedules(nowIso) {
        return clone(load().schedules.filter((s) => s.enabled && String(s.nextSlotAt) <= String(nowIso)));
      },
      async markScheduleMaterialized(id, nextSlotIso) {
        const db = load(); const s = byId(db.schedules, id);
        if (!s) throw new Error("schedule not found");
        s.nextSlotAt = nextSlotIso; save(db); return clone(s);
      },
      async addUsage(userId, day, { tokens = 0, costMicros = 0 } = {}) {
        const db = load(); const k = userId + "|" + day;
        const cur = db.usage[k] || { tokens: 0, costMicros: 0 };
        cur.tokens += tokens; cur.costMicros += costMicros; db.usage[k] = cur; save(db); return { ...cur };
      },
      async getUsage(userId, day) { return { ...(load().usage[userId + "|" + day] || { tokens: 0, costMicros: 0 }) }; },
      async putWorkflow(w) {
        const db = load(); const i = db.workflows.findIndex((x) => x.id === w.id);
        if (i >= 0) db.workflows[i] = clone(w); else db.workflows.push(clone(w));
        save(db); return clone(w);
      },
      async getWorkflow(id) { return clone(byId(load().workflows, id)); },
      async listWorkflows() { return clone(load().workflows); },
      async putWorkflowVersion(v) {
        const db = load();
        if (db.versions.some((x) => x.workflowId === v.workflowId && x.id === v.id)) throw new Error("UNIQUE workflow versions are immutable");
        db.versions.push(clone(v)); save(db); return clone(v);
      },
      async getWorkflowVersion(workflowId, versionId) {
        return clone(load().versions.find((x) => x.workflowId === workflowId && x.id === versionId) || null);
      },
      async listWorkflowVersions(workflowId) {
        return load().versions.map((v, i) => [v, i])
          .filter(([v]) => v.workflowId === workflowId)
          .sort((a, b) => String(b[0].createdAt).localeCompare(String(a[0].createdAt)) || b[1] - a[1])
          .map(([v]) => clone(v));
      },
      async putExecution(e) {
        const db = load();
        if (db.executions.some((x) => x.id === e.id)) throw new Error("UNIQUE duplicate execution id");
        db.executions.push(clone(e)); save(db); return clone(e);
      },
      async getExecution(id) { return clone(byId(load().executions, id)); },
      async listExecutions({ workflowId, limit = 50 } = {}) {
        return load().executions.map((e, i) => [e, i])
          .filter(([e]) => !workflowId || e.workflowId === workflowId)
          .sort((a, b) => String(b[0].createdAt).localeCompare(String(a[0].createdAt)) || b[1] - a[1])
          .slice(0, limit).map(([e]) => clone(e));
      },
      async updateExecutionIfVersion(id, expectedVersion, patch) {
        const db = load(); const cur = byId(db.executions, id);
        if (!cur || cur.version !== expectedVersion) return null;
        Object.assign(cur, patch, { version: cur.version + 1, updatedAt: patch.updatedAt || cur.updatedAt });
        save(db); return clone(cur);
      },
      async putAgent(a) {
        const db = load(); const i = db.agents.findIndex((x) => x.id === a.id);
        if (i >= 0) db.agents[i] = clone(a); else db.agents.push(clone(a));
        save(db); return clone(a);
      },
      async getAgent(id) { return clone(byId(load().agents || [], id)); },
      async listAgents() { return clone(load().agents || []); },
      async deleteAgent(id) {
        const db = load();
        db.agents = db.agents.filter((x) => x.id !== id);
        db.agentMemory = (db.agentMemory || []).filter((m) => m.agentId !== id);
        save(db);
      },
      async putAgentMemory(e) {
        const db = load(); db.agentMemory = db.agentMemory || [];
        const i = db.agentMemory.findIndex((x) => x.id === e.id);
        if (i >= 0) db.agentMemory[i] = clone(e); else db.agentMemory.push(clone(e));
        save(db); return clone(e);
      },
      async getAgentMemory(id) { return clone(byId(load().agentMemory || [], id)); },
      async listAgentMemory({ scope, ownerId, agentId } = {}) {
        return clone((load().agentMemory || []).filter((m) =>
          (!scope || m.scope === scope) && (!ownerId || m.ownerId === ownerId) && (!agentId || m.agentId === agentId)));
      },
      async deleteAgentMemory(id) {
        const db = load(); db.agentMemory = (db.agentMemory || []).filter((m) => m.id !== id); save(db);
      },
      async clearAgentMemory(agentId) {
        const db = load(); db.agentMemory = (db.agentMemory || []).filter((m) => m.agentId !== agentId); save(db);
      },
      async putPluginInstall(r) {
        const db = load(); db.pluginInstalls = db.pluginInstalls || [];
        const i = db.pluginInstalls.findIndex((x) => x.id === r.id);
        if (i >= 0) db.pluginInstalls[i] = clone(r); else db.pluginInstalls.push(clone(r));
        save(db); return clone(r);
      },
      async getPluginInstall(id) { return clone(byId(load().pluginInstalls || [], id)); },
      async listPluginInstalls() { return clone(load().pluginInstalls || []); },
      async deletePluginInstall(id) {
        const db = load();
        db.pluginInstalls = (db.pluginInstalls || []).filter((x) => x.id !== id);
        db.credentials = db.credentials.filter((c) => !(c.ownerKind === "plugin" && c.ownerId === id));
        save(db);
      },
      async putPluginRepo(r) {
        const db = load(); db.pluginRepos = db.pluginRepos || [];
        const i = db.pluginRepos.findIndex((x) => x.id === r.id);
        if (i >= 0) db.pluginRepos[i] = clone(r); else db.pluginRepos.push(clone(r));
        save(db); return clone(r);
      },
      async getPluginRepo(id) { return clone(byId(load().pluginRepos || [], id)); },
      async listPluginRepos() { return clone(load().pluginRepos || []); },
      async insertEvent(e) {
        const db = load(); db.events = db.events || [];
        if (e.idempotencyKey && db.events.some((x) => x.userId === e.userId && x.idempotencyKey === e.idempotencyKey)) throw new Error("UNIQUE duplicate event idempotency key");
        db.events.push(clone(e)); save(db); return clone(e);
      },
      async getEvent(id) { return clone(byId(load().events || [], id)); },
      async updateEvent(id, patch) {
        const db = load(); db.events = db.events || [];
        const cur = byId(db.events, id);
        if (!cur) throw new Error("event not found");
        Object.assign(cur, clone(patch), { id: cur.id });
        save(db); return clone(cur);
      },
      async listEvents({ userId, type, limit = 500 } = {}) {
        return clone((load().events || [])
          .filter((e) => (!userId || e.userId === userId) && (!type || e.type === type))
          .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
          .slice(0, limit));
      },
      async putTrigger(t) {
        const db = load(); db.triggers = db.triggers || [];
        const i = db.triggers.findIndex((x) => x.id === t.id);
        if (i >= 0) db.triggers[i] = clone(t); else db.triggers.push(clone(t));
        save(db); return clone(t);
      },
      async getTrigger(id) { return clone(byId(load().triggers || [], id)); },
      async listTriggers({ userId, type, workflowId, limit = 500 } = {}) {
        return clone((load().triggers || [])
          .filter((t) => (!userId || t.userId === userId) && (!type || t.type === type) && (!workflowId || t.workflowId === workflowId))
          .slice(0, limit));
      },
      async getTriggerByWebhookSlug(slug) {
        if (!slug) return null;
        return clone((load().triggers || []).find((t) => t.webhookSlug === slug) || null);
      },
      async deleteTrigger(id) {
        const db = load();
        db.triggers = (db.triggers || []).filter((x) => x.id !== id);
        db.credentials = db.credentials.filter((c) => !(c.ownerKind === "trigger" && c.ownerId === id));
        save(db);
      },
      async deletePluginRepo(id) {
        const db = load(); db.pluginRepos = (db.pluginRepos || []).filter((x) => x.id !== id); save(db);
      },
    };
    return store;
  }

  /* --- Workflow library (versions over the local store) --- */
  function createWorkflowLibrary(storage) {
    const store = createLocalStore(storage);
    async function snapshot(workflowId, graph, author, label) {
      const version = {
        id: uid("ver"), workflowId, author: author || "user", label: label || null,
        graph: clone(graph), hash: sha256HexSync(stableStringify(graph)),
        createdAt: new Date().toISOString(),
      };
      await store.putWorkflowVersion(version);
      return version;
    }
    return {
      store,
      async createWorkflow(name, graph, author = "user") {
        const g = graph || createEmptyGraph(name);
        const wf = { id: uid("wf"), name: String(name || g.name || "Untitled"), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), headVersionId: null };
        await store.putWorkflow(wf);
        const version = await snapshot(wf.id, g, author, null);
        const updated = await store.putWorkflow({ ...wf, headVersionId: version.id, updatedAt: new Date().toISOString() });
        return { workflow: updated, version };
      },
      async saveNewVersion(workflowId, graph, { author = "user", label = null } = {}) {
        const wf = await store.getWorkflow(workflowId);
        if (!wf) throw new Error("workflow not found");
        const version = await snapshot(workflowId, graph, author, label);
        const updated = await store.putWorkflow({ ...wf, headVersionId: version.id, updatedAt: new Date().toISOString() });
        return { workflow: updated, version };
      },
      async restoreVersion(workflowId, versionId, opts = {}) {
        const v = await store.getWorkflowVersion(workflowId, versionId);
        if (!v) throw new Error("workflow version not found");
        if (sha256HexSync(stableStringify(v.graph)) !== v.hash) throw new Error("integrity_error: version hash mismatch");
        return this.saveNewVersion(workflowId, clone(v.graph), { author: opts.author || "user", label: opts.label || ("restore:" + versionId) });
      },
      listWorkflows: () => store.listWorkflows(),
      listVersions: (id) => store.listWorkflowVersions(id),
      async getHead(workflowId) {
        const wf = await store.getWorkflow(workflowId);
        if (!wf) return null;
        const version = await store.getWorkflowVersion(workflowId, wf.headVersionId);
        return { workflow: wf, version };
      },
      listExecutions: (workflowId) => store.listExecutions({ workflowId, limit: 100 }),
      verifyVersionHash: async (version) => sha256HexSync(stableStringify(version.graph)) === version.hash,
    };
  }

  function summarizeExecution(execution) {
    if (!execution) return [];
    const rows = [];
    const results = (execution.state && execution.state.nodeResults) || {};
    for (const [nodeId, r] of Object.entries(results)) {
      rows.push({ nodeId, port: r.port || null, json: r.json || {}, error: null });
    }
    if (execution.error) rows.push({ nodeId: execution.error.nodeId || "(execution)", port: null, json: {}, error: execution.error.message || String(execution.error) });
    return rows;
  }

  return {
    sha256HexSync, stableStringify, clone, uid,
    catalogNodes, descriptorFor, portAllowed, defaultParameters,
    createEmptyGraph, nodeById, addNodeToGraph, removeNodeFromGraph, duplicateNodeInGraph,
    connectNodes, disconnectNodes, setNodeParameter, setNodeDisabled,
    validateGraphForBuilder, serializeDraft, parseDraft, createDraftStore,
    createLocalStore, createWorkflowLibrary, summarizeExecution,
  };
});
