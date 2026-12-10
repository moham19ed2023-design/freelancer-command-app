// Visual Workflow Builder (Phase 3). ES module: imports the copied
// cloud core (www/cloud-core/, byte-identical to cloud-agent/core) so
// the browser runs the exact engine the Node tests exercise.
// Canvas/view state (viewport, selection, case ports) lives here and
// in builder drafts — never in the execution graph (node `position`
// is view metadata the engine ignores).
import {
  createWorkflowEngine, createTaskService, validateWorkflow, createAgentRegistry,
  createAgentRuntime, createSupervisor, createProviderRegistry, createMockProvider,
  createOpenAiCompatibleProvider, createPolicy, createVault, createMcpGateway,
  createNodeRegistry, createPluginRegistry, createEventBus, createTriggerService,
} from "../cloud-core/index.js";
import { createFetchTransportFactory, browserDnsResolver, isLocalOrigin } from "./mcp-browser-transport.js";

const BM = globalThis.FCBuilderModel;
const NODE_W = 190, NODE_H = 64;
let active = null;

function tr(key) {
  const st = globalThis.FCState ? globalThis.FCState.load() : { settings: { lang: "ar" } };
  return globalThis.FCUI ? globalThis.FCUI.t(st, key) : key;
}
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function svgEl(tag, attrs = {}) {
  const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  return n;
}
function closestData(node, attr) {
  let cur = node;
  while (cur && cur !== document.body) {
    if (cur.dataset && cur.dataset[attr] != null) return cur;
    cur = cur.parentElement;
  }
  return null;
}
async function sha256Hex(text) {
  if (crypto && crypto.subtle) {
    const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
  }
  return BM.sha256HexSync(text);
}

function financeHostFromLocal() {
  const S = globalThis.FCState, D = globalThis.FCDomain;
  if (!S || !D) return null;
  return {
    async listOverdue({ nowIso }) {
      const st = S.load();
      const today = String(nowIso || "").slice(0, 10);
      const items = [];
      const totals = {};
      for (const doc of st.documents || []) {
        if (doc.kind !== "invoice") continue;
        if (D.derivedStatus(doc, st.payments, today) !== "overdue") continue;
        const bal = D.balanceMinor(doc, st.payments);
        if (bal <= 0) continue;
        items.push({ id: doc.id, number: doc.number, clientId: doc.clientId, totalMinor: bal, currency: doc.currency });
        totals[doc.currency] = (totals[doc.currency] || 0) + bal;
      }
      return { count: items.length, totalMinorByCurrency: totals, items };
    },
    async summarizeIncome({ month }) {
      const st = S.load();
      const m = month || new Date().toISOString().slice(0, 7);
      const base = st.settings.baseCurrency || "USD";
      return { month: m, totalMinor: D.monthlyEarned(st.payments, m, base), currency: base };
    },
    async draftInvoice({ clientId, currency, amountMinor }) {
      const st = S.load();
      if (!(st.clients || []).some((c) => c.id === clientId)) throw new Error("client not found: " + clientId);
      const doc = {
        id: S.mkId(), kind: "invoice", number: "", clientId, projectId: null,
        status: "draft", issueDate: S.todayISO(), dueDate: null, currency,
        items: [{ desc: "Draft invoice", qty: "1", unitPriceMinor: amountMinor, lineTotalMinor: amountMinor }],
        discountMinor: 0, taxRateBps: 0, totalMinor: amountMinor, notes: "",
        sourceQuoteId: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      };
      doc.number = D.allocateNumber(st, "invoice", doc.issueDate);
      st.documents.push(doc);
      S.save(st);
      return { id: doc.id, number: doc.number, status: "draft" };
    },
  };
}

function createWebCryptoAdapter(masterKeyB64) {
  let keyPromise = null;
  async function key() {
    if (!keyPromise) {
      const bin = atob(masterKeyB64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      keyPromise = crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
    }
    return keyPromise;
  }
  return {
    async encrypt(plaintext) {
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, await key(), new TextEncoder().encode(String(plaintext)));
      return {
        nonceB64: btoa(String.fromCharCode(...nonce)),
        ciphertextB64: btoa(String.fromCharCode(...new Uint8Array(ct))),
      };
    },
    async decrypt({ nonceB64, ciphertextB64 }) {
      const dec = (b64) => { const bin = atob(b64); const o = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) o[i] = bin.charCodeAt(i); return o; };
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: dec(nonceB64) }, await key(), dec(ciphertextB64));
      return new TextDecoder().decode(pt);
    },
  };
}

async function createLocalAgentRuntime(store, workflowService, nodeRegistry = null) {
  const providers = createProviderRegistry();
  providers.register("mock", createMockProvider());
  providers.register("openai-compatible", createOpenAiCompatibleProvider({ fetchFn: (u, o) => fetch(u, o) }));
  const registry = createAgentRegistry({ store, now: () => new Date().toISOString() });
  let vault = null;
  try {
    const secure = globalThis.Capacitor && globalThis.Capacitor.Plugins && globalThis.Capacitor.Plugins.NativeSecureStore;
    if (secure) {
      let keyRes = await secure.getSecret({ key: "vaultMasterKey" });
      let key = keyRes && keyRes.value;
      if (!key) {
        const buf = new Uint8Array(32);
        crypto.getRandomValues(buf);
        key = btoa(String.fromCharCode(...buf));
        await secure.setSecret({ key: "vaultMasterKey", value: key });
      }
      vault = createVault({ store, cryptoAdapter: createWebCryptoAdapter(key) });
    }
  } catch { vault = null; }
  const policy = createPolicy({ hashFn: sha256Hex });
  const gateway = createMcpGateway({
    store, vault, policy,
    transportFactory: createFetchTransportFactory({ fetchFn: (u, o) => fetch(u, o), allowLoopbackHttp: isLocalOrigin() }),
    resolver: browserDnsResolver,
    allowPrivateHostsForTest: isLocalOrigin(),
  });
  const plugins = nodeRegistry ? createPluginRegistry({
    store, nodeRegistry, policy, vault, mcpGateway: gateway,
    sha256HexFn: sha256Hex, fetchFn: (u, o) => fetch(u, o), resolver: browserDnsResolver,
    allowPrivateHostsForTest: isLocalOrigin(),
  }) : null;
  const runtime = createAgentRuntime({ store, registry, policy, vault, providers, financeHost: financeHostFromLocal(), workflowService, mcpGateway: gateway, pluginRegistry: plugins });
  const supervisor = createSupervisor({ runtime, registry, store });
  return { runtime, supervisor, registry, gateway, plugins, vault, policy };
}

async function mountBuilder(workflowId) {
  const root = document.getElementById("builder-root");
  if (!root || root.dataset.workflowId !== workflowId || !BM) return;
  if (active && active.abort) active.abort.abort();
  const controller = new AbortController();
  active = { workflowId, root, abort: controller };
  const signal = controller.signal;

  const store = BM.createLocalStore(localStorage);
  const nowFn = () => new Date().toISOString();
  const tasks = createTaskService({ store, now: nowFn });
  let engine;
  try {
    let engineRef = null;
    const workflowServiceProxy = { createWorkflow: (args) => engineRef.workflows.createWorkflow(args) };
    const nodeRegistry = createNodeRegistry();
    const { runtime, supervisor, gateway, plugins, vault, policy } = await createLocalAgentRuntime(store, workflowServiceProxy, nodeRegistry);
    var eventBus = createEventBus({ store, taskService: tasks, hashFn: sha256Hex, now: nowFn });
    var triggers = null;
    let triggersRef = null;
    engine = createWorkflowEngine({
      store, taskService: tasks, hashFn: sha256Hex, now: nowFn, financeHost: financeHostFromLocal(),
      agentRuntime: runtime, agentSupervisor: supervisor, mcpGateway: gateway, nodeRegistry, pluginRegistry: plugins,
      onExecutionFinished: (info) => (triggersRef ? triggersRef.handleExecutionFinished(info) : null),
    });
    engineRef = engine;
    if (plugins) await plugins.rehydrate();
    triggers = createTriggerService({
      store, vault, policy, eventBus, taskService: tasks, now: nowFn,
      engine: { createExecution: (args) => engine.createExecution(args) },
      fullEngine: { runExecution: (id) => engine.runExecution(id) },
      nodeRegistry,
      pollTransportFactory: () => ({ async poll() { throw new Error("poll transports are configured in the cloud worker"); } }),
      hmacSha256Hex: async (secret, msg) => sha256Hex(String(secret) + "|" + msg),
      sha256HexFn: sha256Hex,
      resolver: browserDnsResolver,
      allowPrivateHostsForTest: isLocalOrigin(),
    });
    triggersRef = triggers;
    eventBus.setRouter((event) => triggers.routeEvent(event));
  } catch (e) {
    root.textContent = String(e && e.message || e);
    return;
  }
  const lib = BM.createWorkflowLibrary(localStorage);
  const draftStore = BM.createDraftStore(localStorage);
  const head = await lib.getHead(workflowId);
  if (!head || !head.version) { root.textContent = "workflow not found"; return; }
  const draft = draftStore.get(workflowId);
  let graph = draft ? draft.graph : JSON.parse(JSON.stringify(head.version.graph));
  let positions = draft ? (draft.positions || {}) : {};
  let casePorts = draft ? (draft.casePorts || {}) : {};
  let viewport = draft ? (draft.viewport || { x: 0, y: 0, k: 1 }) : { x: 0, y: 0, k: 1 };
  for (const n of graph.nodes || []) {
    if (!positions[n.id] && Array.isArray(n.position)) positions[n.id] = n.position;
    if (!positions[n.id]) positions[n.id] = [120 + (graph.nodes.indexOf(n) % 4) * 230, 140 + Math.floor(graph.nodes.indexOf(n) / 4) * 130];
  }
  let selected = null; // {kind:"node",id} | {kind:"edge",from,port,to}
  let connectFrom = null;
  let pointerGraph = null;
  let undoStack = [], redoStack = [];
  let saveTimer = null;

  root.replaceChildren();
  const toolbar = el("div", "builder-toolbar");
  const back = el("a", "btn small", tr("backToWorkflows")); back.href = "#/workflows";
  const nameInput = el("input", "builder-name");
  nameInput.value = graph.name || "";
  nameInput.setAttribute("aria-label", tr("workflowName"));
  const savedAt = el("span", "muted", "");
  const publishBtn = el("button", "btn primary small", tr("publish")); publishBtn.type = "button";
  const runBtn = el("button", "btn small", tr("testRun")); runBtn.type = "button";
  const versionsBtn = el("button", "btn small", tr("versions")); versionsBtn.type = "button";
  const exportBtn = el("button", "btn small", tr("exportWorkflow")); exportBtn.type = "button";
  const importLabel = el("label", "btn small file-btn", tr("importWorkflow"));
  const importInput = el("input"); importInput.type = "file"; importInput.accept = "application/json,.json"; importInput.hidden = true;
  importLabel.appendChild(importInput);
  const runLoc = el("select", "btn small");
  runLoc.setAttribute("aria-label", tr("runLocation"));
  for (const [val, key] of [["local", "localRun"], ["cloud", "cloudRun"]]) {
    const o = el("option", null, tr(key)); o.value = val; runLoc.appendChild(o);
  }
  const triggersBtn = el("button", "btn small", tr("triggers")); triggersBtn.type = "button";
  toolbar.append(back, nameInput, savedAt, publishBtn, runBtn, runLoc, versionsBtn, triggersBtn, exportBtn, importLabel);

  const versionsPanel = el("div", "card builder-panel"); versionsPanel.hidden = true;
  const triggersPanel = el("div", "card builder-panel"); triggersPanel.hidden = true;
  const layout = el("div", "builder-layout");
  const palette = el("aside", "builder-palette card");
  const canvasWrap = el("div", "builder-canvas-wrap");
  const svg = svgEl("svg", { class: "builder-canvas", tabindex: "0", role: "application", "aria-label": tr("buildWorkflow") });
  canvasWrap.appendChild(svg);
  const inspector = el("aside", "builder-inspector card");
  layout.append(palette, canvasWrap, inspector);
  const errorsPanel = el("div", "builder-panel");
  const runPanel = el("div", "builder-panel");
  root.append(toolbar, versionsPanel, triggersPanel, layout, errorsPanel, runPanel);

  // Single source of truth: the live registry (builtins + enabled
  // plugin nodes after rehydrate), falling back to the static catalog.
  const liveTypes = engine.listNodeTypes();
  const catalog = liveTypes.length ? liveTypes : BM.catalogNodes();
  const descOf = (type) => BM.descriptorFor(catalog, type);
  const nodeOf = (id) => (graph.nodes || []).find((n) => n.id === id) || null;

  function posOf(nodeId) { return positions[nodeId] || [120, 140]; }
  function outputPortsFor(node) {
    const desc = descOf(node.type);
    let ports = desc && desc.ports ? desc.ports.slice() : ["main"];
    if (node.type === "flow.switch") {
      const fromConns = Object.keys((graph.connections || {})[node.id] || {});
      const temps = (casePorts[node.id] || []).map((v) => "case:" + v);
      ports = [...new Set([...temps, ...fromConns.filter((p) => p.startsWith("case:")), "default"])];
    }
    return ports.filter((p) => p !== "error" || ((graph.connections || {})[node.id] || {}).error);
  }
  function portPos(node, port, isInput) {
    const [x, y] = posOf(node.id);
    if (isInput) return [x, y + NODE_H / 2];
    const ports = outputPortsFor(node);
    const i = Math.max(0, ports.indexOf(port));
    return [x + NODE_W, y + 22 + i * 20];
  }
  function toGraph(clientX, clientY) {
    const r = svg.getBoundingClientRect();
    return { x: (clientX - r.left - viewport.x) / viewport.k, y: (clientY - r.top - viewport.y) / viewport.k };
  }

  function renderCanvas() {
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    const g = svgEl("g", { transform: "translate(" + viewport.x + " " + viewport.y + ") scale(" + viewport.k + ")" });
    svg.appendChild(g);
    for (const [fromId, ports] of Object.entries(graph.connections || {})) {
      const from = nodeOf(fromId);
      if (!from) continue;
      for (const [port, groups] of Object.entries(ports)) {
        for (const group of groups || []) {
          for (const t of group || []) {
            const to = nodeOf(t.node);
            if (!to) continue;
            const [x1, y1] = portPos(from, port, false);
            const [x2, y2] = portPos(to, "main", true);
            const path = svgEl("path", {
              d: "M" + x1 + " " + y1 + " C " + (x1 + 50) + " " + y1 + ", " + (x2 - 50) + " " + y2 + ", " + x2 + " " + y2,
              class: "bedge" + (selected && selected.kind === "edge" && selected.from === fromId && selected.port === port && selected.to === t.node ? " selected" : ""),
            });
            path.dataset.from = fromId; path.dataset.port = port; path.dataset.to = t.node;
            g.appendChild(path);
          }
        }
      }
    }
    if (connectFrom && pointerGraph) {
      const from = nodeOf(connectFrom.nodeId);
      if (from) {
        const [x1, y1] = portPos(from, connectFrom.port, false);
        g.appendChild(svgEl("path", {
          d: "M" + x1 + " " + y1 + " L " + pointerGraph.x + " " + pointerGraph.y, class: "bedge-temp",
        }));
      }
    }
    for (const node of graph.nodes || []) {
      const [x, y] = posOf(node.id);
      const nodeG = svgEl("g", {
        class: "bnode" + (selected && selected.kind === "node" && selected.id === node.id ? " selected" : ""),
        tabindex: "0", role: "button",
        "aria-label": node.type + " " + node.id,
        "data-node-id": node.id,
      });
      const rect = svgEl("rect", { x, y, width: NODE_W, height: NODE_H, rx: 12 });
      nodeG.appendChild(rect);
      const riskFill = node.type === "logic.approve" || (descOf(node.type) || {}).riskClass === "sensitive"
        ? "#b3261e" : (descOf(node.type) || {}).riskClass === "read" ? "#14663f" : "#8f4700";
      const risk = svgEl("circle", { cx: x + NODE_W - 14, cy: y + 14, r: 6, fill: riskFill, class: "bnode-risk" });
      nodeG.appendChild(risk);
      const t1 = svgEl("text", { x: x + 12, y: y + 26, direction: "ltr" }); t1.textContent = node.type; nodeG.appendChild(t1);
      const t2 = svgEl("text", { x: x + 12, y: y + 48, class: "bnode-sub", direction: "ltr" }); t2.textContent = node.id; nodeG.appendChild(t2);
      const inPort = svgEl("circle", { cx: x, cy: y + NODE_H / 2, r: 7, class: "bport bport-in" });
      inPort.dataset.inputPort = node.id;
      nodeG.appendChild(inPort);
      for (const port of outputPortsFor(node)) {
        const [px, py] = portPos(node, port, false);
        const c = svgEl("circle", { cx: px, cy: py, r: 7, class: "bport bport-out" });
        c.dataset.portOut = node.id; c.dataset.portName = port;
        nodeG.appendChild(c);
      }
      g.appendChild(nodeG);
    }
  }

  function renderPalette() {
    palette.replaceChildren();
    const groups = {};
    for (const d of catalog) {
      const cat = d.type.includes(".") ? d.type.split(".")[0] : "other";
      (groups[cat] = groups[cat] || []).push(d);
    }
    for (const [cat, items] of Object.entries(groups)) {
      const det = el("details"); if (cat === "trigger" || cat === "flow") det.open = true;
      const sum = el("summary", null, cat);
      det.appendChild(sum);
      for (const d of items) {
        const b = el("button", "pal-node");
        b.type = "button";
        b.setAttribute("aria-label", tr("addNode") + " " + d.type);
        const l = el("span", null, d.type);
        const plus = el("span", null, "+");
        b.append(l, plus);
        b.addEventListener("click", () => {
          pushHistory();
          const r = svg.getBoundingClientRect();
          const center = { x: (r.width / 2 - viewport.x) / viewport.k, y: (r.height / 2 - viewport.y) / viewport.k };
          const stagger = (graph.nodes.length % 6) * 36;
          const added = BM.addNodeToGraph(graph, d.type, { position: [Math.round(center.x - NODE_W / 2 + stagger), Math.round(center.y - NODE_H / 2 + stagger * 0.66)], catalog });
          graph = added.graph;
          positions[added.node.id] = added.node.position;
          selected = { kind: "node", id: added.node.id };
          afterMutation();
        }, { signal });
        det.appendChild(b);
      }
      palette.appendChild(det);
    }
  }

  function renderErrors(errors) {
    errorsPanel.replaceChildren();
    const h = el("h2", null, tr("validationErrors"));
    const ul = el("ul", "builder-errors");
    if (!errors || !errors.length) {
      const li = el("li", "muted", tr("noValidationErrors"));
      ul.appendChild(li);
      publishBtn.disabled = false;
    } else {
      publishBtn.disabled = true;
      for (const e of errors) {
        const li = el("li", "muted", (e.nodeId ? e.nodeId + ": " : "") + e.code + " — " + e.message);
        li.setAttribute("role", "alert");
        ul.appendChild(li);
      }
    }
    errorsPanel.append(h, ul);
  }

  function currentErrors() {
    let canonical = [];
    try { canonical = validateWorkflow(graph).errors || []; } catch (e) { canonical = [{ code: "validation_error", message: String(e.message || e) }]; }
    const snap = canonical.length ? canonical : BM.validateGraphForBuilder(graph, catalog).errors;
    return snap.map((e) => ({ code: e.code, message: e.message, nodeId: e.nodeId || null }));
  }

  function renderInspector() {
    inspector.replaceChildren();
    inspector.appendChild(el("h2", null, tr("inspector")));
    if (selected && selected.kind === "edge") {
      const p = el("p", "muted", selected.from + " · " + selected.port + " → " + selected.to);
      const btn = el("button", "btn small danger", tr("disconnect")); btn.type = "button";
      btn.addEventListener("click", () => {
        pushHistory();
        graph = BM.disconnectNodes(graph, selected.from, selected.port, selected.to);
        selected = null;
        afterMutation();
      }, { signal });
      inspector.append(p, btn);
      return;
    }
    const node = selected && selected.kind === "node" ? nodeOf(selected.id) : null;
    if (!node) {
      inspector.appendChild(el("p", "muted", tr("addNode")));
      return;
    }
    const desc = descOf(node.type);
    const head = el("p", null, node.type + " · " + node.id);
    const risk = el("p", "muted", tr("risk") + ": " + ((desc && desc.riskClass) || "draft"));
    inspector.append(head, risk);
    const params = node.parameters || {};
    for (const [field, def] of Object.entries((desc && desc.parameters) || {})) {
      const wrap = el("label", "field");
      const lab = el("span", null, field + (def.required ? " *" : "") + (/ref$/i.test(field) ? " (" + tr("inspector") + ")" : ""));
      wrap.appendChild(lab);
      let input;
      const cur = params[field];
      if (def.type === "enum") {
        input = el("select");
        for (const opt of def.enum || []) {
          const o = el("option", null, opt); o.value = opt; if (opt === cur) o.selected = true;
          input.appendChild(o);
        }
      } else if (def.type === "boolean") {
        input = el("input"); input.type = "checkbox"; input.checked = !!cur;
      } else if (def.type === "object" || def.type === "array") {
        input = el("textarea"); input.rows = 3;
        input.value = cur == null ? "" : JSON.stringify(cur, null, 1);
      } else if (def.type === "number" || def.type === "integer") {
        input = el("input"); input.type = "number"; if (def.type === "integer") input.step = "1";
        input.value = cur == null ? "" : String(cur);
      } else {
        input = el("input"); input.type = "text"; input.value = cur == null ? "" : String(cur);
        if (/ref$/i.test(field)) input.placeholder = "cred_…";
      }
      input.setAttribute("aria-label", field);
      const apply = () => {
        let value;
        if (def.type === "boolean") value = input.checked;
        else if (def.type === "object" || def.type === "array") {
          try { value = input.value.trim() ? JSON.parse(input.value) : (def.type === "array" ? [] : {}); }
          catch { return; }
        } else if (def.type === "number" || def.type === "integer") value = input.value === "" ? undefined : Number(input.value);
        else value = input.value;
        pushHistory();
        graph = BM.setNodeParameter(graph, node.id, field, value);
        afterMutation(true);
      };
      input.addEventListener("change", apply, { signal });
      wrap.appendChild(input);
      inspector.appendChild(wrap);
    }
    if (node.type === "flow.switch") {
      const wrap = el("div", "field");
      const lab = el("span", null, tr("caseValue"));
      const inp = el("input"); inp.type = "text"; inp.setAttribute("aria-label", tr("caseValue"));
      const btn = el("button", "btn small", tr("addCase")); btn.type = "button";
      btn.addEventListener("click", () => {
        const v = inp.value.trim();
        if (!v) return;
        pushHistory();
        casePorts[node.id] = [...new Set([...(casePorts[node.id] || []), v])];
        afterMutation();
      }, { signal });
      wrap.append(lab, inp, btn);
      inspector.appendChild(wrap);
    }
    if (String(node.type || "").startsWith("trigger.")) {
      const trigBox = el("div", "field trigger-settings");
      trigBox.appendChild(el("h3", null, tr("triggerSettings")));
      const syncBtn = el("button", "btn small", tr("syncTriggers")); syncBtn.type = "button";
      syncBtn.addEventListener("click", async () => {
        try {
          await publish("Trigger sync", true);
          await triggers.syncFromWorkflow(workflowId, { userId: "local" });
          savedAt.textContent = tr("saved");
        } catch (e) { savedAt.textContent = String(e && e.message || e); }
        renderTriggersPanel();
      }, { signal });
      trigBox.appendChild(syncBtn);
      const tickBtn = el("button", "btn small", tr("runTick")); tickBtn.type = "button";
      tickBtn.addEventListener("click", async () => {
        try {
          await triggers.tick();
          await triggers.processDueTasks({ run: true });
          savedAt.textContent = tr("saved");
        } catch (e) { savedAt.textContent = String(e && e.message || e); }
        renderTriggersPanel();
      }, { signal });
      trigBox.appendChild(tickBtn);
      trigBox.appendChild(el("p", "muted", tr("localEventsNote")));
      inspector.appendChild(trigBox);
    }
    const disWrap = el("label", "field");
    const disCb = el("input"); disCb.type = "checkbox"; disCb.checked = !!node.disabled;
    const disLab = el("span", null, tr("nodeDisabled"));
    disWrap.append(disLab, disCb);
    disCb.addEventListener("change", () => {
      pushHistory();
      graph = BM.setNodeDisabled(graph, node.id, disCb.checked);
      afterMutation();
    }, { signal });
    inspector.appendChild(disWrap);
    const row = el("div", "btn-row");
    const dupBtn = el("button", "btn small", tr("duplicateNode")); dupBtn.type = "button";
    dupBtn.addEventListener("click", () => {
      pushHistory();
      const r = BM.duplicateNodeInGraph(graph, node.id);
      if (!r) return;
      graph = r.graph;
      positions[r.node.id] = r.node.position;
      selected = { kind: "node", id: r.node.id };
      afterMutation();
    }, { signal });
    const delBtn = el("button", "btn small danger", tr("deleteNode")); delBtn.type = "button";
    delBtn.addEventListener("click", () => {
      pushHistory();
      graph = BM.removeNodeFromGraph(graph, node.id);
      delete positions[node.id];
      selected = null;
      afterMutation();
    }, { signal });
    row.append(dupBtn, delBtn);
    inspector.appendChild(row);
  }

  function renderRunPanel(exec) {
    runPanel.replaceChildren();
    runPanel.appendChild(el("h2", null, tr("runOutput")));
    if (!exec) return;
    const st = el("p", null, (exec.status || "") + " · " + exec.id.slice(0, 18));
    runPanel.appendChild(st);
    if (exec.error) {
      const a = el("div", "alert error", (exec.error.nodeId || "") + ": " + (exec.error.message || ""));
      a.setAttribute("role", "alert");
      runPanel.appendChild(a);
    }
    const detWrap = el("div");
    for (const row of BM.summarizeExecution(exec)) {
      const d = el("details");
      const s = el("summary", null, row.nodeId + (row.port ? " · " + row.port : ""));
      const pre = el("pre", null, JSON.stringify(row.json, null, 1).slice(0, 2000));
      if (row.error) { const e2 = el("pre", null, String(row.error)); d.append(s, e2); }
      else d.append(s, pre);
      detWrap.appendChild(d);
    }
    runPanel.appendChild(detWrap);
  }

  function scheduleAutosave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      draftStore.save(workflowId, { graph, positions, casePorts, viewport });
      savedAt.textContent = tr("draftSaved") + " " + new Date().toLocaleTimeString();
    }, 400);
  }
  function afterMutation(skipInspector = false) {
    renderCanvas();
    if (!skipInspector) renderInspector();
    renderErrors(currentErrors());
    scheduleAutosave();
  }
  function pushHistory() {
    undoStack.push(JSON.stringify({ graph, positions, casePorts }));
    if (undoStack.length > 50) undoStack.shift();
    redoStack = [];
  }
  function applySnapshot(json) {
    const o = JSON.parse(json);
    graph = o.graph; positions = o.positions; casePorts = o.casePorts;
  }

  function publishableGraph() {
    const g = JSON.parse(JSON.stringify(graph));
    for (const n of g.nodes || []) n.position = positions[n.id] || n.position || [120, 140];
    return g;
  }
  async function publish(label, silent) {
    const pub = publishableGraph();
    const errs = currentErrors();
    if (errs.length) { renderErrors(errs); return null; }
    const res = await engine.saveNewVersion(workflowId, pub, { author: "user", label: label || "Published from builder" });
    draftStore.clear(workflowId);
    if (!silent) savedAt.textContent = tr("publish") + " ✓ " + res.version.id.slice(0, 12);
    if (!versionsPanel.hidden) renderVersions();
    return res;
  }
  async function renderVersions() {
    const list = await engine.listVersions(workflowId);
    versionsPanel.replaceChildren(el("h2", null, tr("versions")));
    for (const v of list) {
      const row = el("div", "row-between");
      const lab = el("span", null, (v.label || v.author || "") + " · " + String(v.createdAt || "").slice(0, 16).replace("T", " ") + " · " + v.hash.slice(0, 8));
      const btn = el("button", "btn small", tr("restore")); btn.type = "button";
      btn.addEventListener("click", async () => {
        if (!confirm(tr("restore") + " " + v.id.slice(0, 12) + "?")) return;
        await engine.restoreVersion(workflowId, v.id, { author: "user" });
        draftStore.clear(workflowId);
        mountBuilder(workflowId);
      }, { signal });
      row.append(lab, btn);
      versionsPanel.appendChild(row);
    }
  }

  publishBtn.addEventListener("click", () => { publish().catch((e) => { savedAt.textContent = String(e && e.message || e); }); }, { signal });
  runBtn.addEventListener("click", async () => {
    try {
      if (runLoc.value === "cloud") {
        const client = globalThis.FCCloudClient.defaultCloudClient();
        const localDb = JSON.parse(localStorage.getItem("fcw1") || "{}");
        const done = await client.publishAndRun({ localDb, workflowId, graph: publishableGraph(), label: "Builder test run", triggerInput: {} });
        renderRunPanel(done);
        return;
      }
      const pub = await publish("Test run", true);
      if (!pub) return;
      const exec = await engine.createExecution({ workflowId, owner: "local", triggerInput: {} });
      const done = await engine.runExecution(exec.id);
      renderRunPanel(done);
    } catch (e) {
      savedAt.textContent = String(e && e.message || e);
    }
  }, { signal });
  versionsBtn.addEventListener("click", () => {
    versionsPanel.hidden = !versionsPanel.hidden;
    if (!versionsPanel.hidden) renderVersions();
  }, { signal });
  exportBtn.addEventListener("click", () => {
    const text = JSON.stringify(publishableGraph(), null, 2);
    const filename = String(graph.name || "workflow").replace(/[^\w\- ]+/g, "-").trim().replace(/ /g, "-") + ".json";
    const native = globalThis.Capacitor && globalThis.Capacitor.Plugins && globalThis.Capacitor.Plugins.NativeFiles;
    const fallback = () => {
      const blob = new Blob([text], { type: "application/json" });
      const a = el("a"); a.href = URL.createObjectURL(blob); a.download = filename;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    };
    if (native && typeof native.saveText === "function") {
      Promise.resolve(native.saveText({ filename, content: text, mime: "application/json" })).catch(fallback);
    } else fallback();
  }, { signal });
  importInput.addEventListener("change", async () => {
    const file = importInput.files && importInput.files[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      const errs = validateWorkflow(parsed).errors || [];
      if (errs.length) { renderErrors(errs.map((e) => ({ code: e.code, message: e.message }))); return; }
      pushHistory();
      graph = parsed;
      positions = {};
      for (const n of graph.nodes || []) positions[n.id] = n.position || [120, 140];
      casePorts = {};
      for (const [src, ports] of Object.entries(graph.connections || {})) {
        casePorts[src] = Object.keys(ports).filter((p) => p.startsWith("case:")).map((p) => p.slice(5));
      }
      selected = null;
      afterMutation();
    } catch (e) {
      renderErrors([{ code: "import_failed", message: String(e && e.message || e) }]);
    }
    importInput.value = "";
  }, { signal });
  nameInput.addEventListener("change", () => {
    graph.name = nameInput.value;
    scheduleAutosave();
  }, { signal });

  /* --- Pointer interactions: drag nodes, pan, pinch/wheel zoom, connect --- */
  const pointers = new Map();
  let drag = null, pinch = null;
  function edgePathD(x1, y1, x2, y2) { return "M" + x1 + " " + y1 + " C " + (x1 + 50) + " " + y1 + ", " + (x2 - 50) + " " + y2 + ", " + x2 + " " + y2; }
  svg.addEventListener("pointerdown", (e) => {
    try { if (e.pointerId != null) svg.setPointerCapture(e.pointerId); } catch { /* synthetic pointers in tests */ }
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      const [p1, p2] = [...pointers.values()];
      pinch = { d0: Math.hypot(p1.x - p2.x, p1.y - p2.y) || 1, k0: viewport.k, mid0: { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 }, vp0: { ...viewport } };
      drag = null;
      return;
    }
    const outPort = closestData(e.target, "portOut");
    if (outPort) {
      connectFrom = { nodeId: outPort.dataset.portOut, port: outPort.dataset.portName };
      selected = { kind: "node", id: outPort.dataset.portOut };
      pointerGraph = toGraph(e.clientX, e.clientY);
      e.preventDefault();
      return;
    }
    const nodeEl = closestData(e.target, "nodeId");
    if (nodeEl) {
      selected = { kind: "node", id: nodeEl.dataset.nodeId };
      drag = { kind: "node", nodeId: nodeEl.dataset.nodeId, startX: e.clientX, startY: e.clientY, origin: [...posOf(nodeEl.dataset.nodeId)], moved: false };
      renderInspector();
      e.preventDefault();
      return;
    }
    const edgeEl = closestData(e.target, "from");
    if (edgeEl && edgeEl.classList && edgeEl.classList.contains("bedge")) {
      selected = { kind: "edge", from: edgeEl.dataset.from, port: edgeEl.dataset.port, to: edgeEl.dataset.to };
      renderCanvas(); renderInspector();
      e.preventDefault();
      return;
    }
    selected = null;
    drag = { kind: "pan", startX: e.clientX, startY: e.clientY, origin: { ...viewport } };
    renderInspector();
  }, { signal });
  svg.addEventListener("pointermove", (e) => {
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch && pointers.size >= 2) {
      const [p1, p2] = [...pointers.values()];
      const dist = Math.hypot(p1.x - p2.x, p1.y - p2.y) || 1;
      const mid = { x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 };
      const r = svg.getBoundingClientRect();
      const gx = (pinch.mid0.x - r.left - pinch.vp0.x) / pinch.vp0.k;
      const gy = (pinch.mid0.y - r.top - pinch.vp0.y) / pinch.vp0.k;
      viewport.k = Math.max(0.3, Math.min(2.5, pinch.k0 * (dist / pinch.d0)));
      viewport.x = (mid.x - r.left) - gx * viewport.k;
      viewport.y = (mid.y - r.top) - gy * viewport.k;
      renderCanvas();
      return;
    }
    if (connectFrom) {
      pointerGraph = toGraph(e.clientX, e.clientY);
      renderCanvas();
      return;
    }
    if (!drag) return;
    const dx = e.clientX - drag.startX, dy = e.clientY - drag.startY;
    if (drag.kind === "node") {
      if (!drag.moved && Math.hypot(dx, dy) > 3) { pushHistory(); drag.moved = true; }
      positions[drag.nodeId] = [drag.origin[0] + dx / viewport.k, drag.origin[1] + dy / viewport.k];
      renderCanvas();
    } else if (drag.kind === "pan") {
      viewport.x = drag.origin.x + dx;
      viewport.y = drag.origin.y + dy;
      renderCanvas();
    }
  }, { signal });
  function endPointer(e) {
    const wasPinch = !!pinch;
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    if (connectFrom && !wasPinch) {
      const target = document.elementFromPoint(e.clientX, e.clientY);
      const inPort = target ? closestData(target, "inputPort") : null;
      if (inPort) {
        const res = BM.connectNodes(graph, connectFrom.nodeId, connectFrom.port, inPort.dataset.inputPort, { catalog });
        if (res.ok) {
          pushHistory();
          graph = res.graph;
          scheduleAutosave();
        } else {
          renderErrors([{ code: res.error, message: res.error, nodeId: connectFrom.nodeId }]);
        }
      }
      connectFrom = null;
      pointerGraph = null;
      afterMutation();
      return;
    }
    if (drag && drag.kind === "node" && drag.moved) scheduleAutosave();
    if (drag && drag.kind === "pan") scheduleAutosave();
    drag = null;
  }
  svg.addEventListener("pointerup", endPointer, { signal });
  svg.addEventListener("pointercancel", endPointer, { signal });
  svg.addEventListener("wheel", (e) => {
    e.preventDefault();
    const before = toGraph(e.clientX, e.clientY);
    viewport.k = Math.max(0.3, Math.min(2.5, viewport.k * Math.exp(-e.deltaY * 0.001)));
    const r = svg.getBoundingClientRect();
    viewport.x = (e.clientX - r.left) - before.x * viewport.k;
    viewport.y = (e.clientY - r.top) - before.y * viewport.k;
    renderCanvas();
    scheduleAutosave();
  }, { signal, passive: false });
  svg.addEventListener("keydown", (e) => {
    const tag = (e.target && e.target.tagName) || "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); redo(); return; }
    if ((e.key === "Delete" || e.key === "Backspace") && selected) {
      e.preventDefault();
      pushHistory();
      if (selected.kind === "node") {
        graph = BM.removeNodeFromGraph(graph, selected.id);
        delete positions[selected.id];
      } else {
        graph = BM.disconnectNodes(graph, selected.from, selected.port, selected.to);
      }
      selected = null;
      afterMutation();
      return;
    }
    if (selected && selected.kind === "node" && e.key.startsWith("Arrow")) {
      e.preventDefault();
      const step = e.shiftKey ? 25 : 5;
      const p = posOf(selected.id);
      if (e.key === "ArrowLeft") p[0] -= step;
      if (e.key === "ArrowRight") p[0] += step;
      if (e.key === "ArrowUp") p[1] -= step;
      if (e.key === "ArrowDown") p[1] += step;
      positions[selected.id] = p;
      renderCanvas();
      scheduleAutosave();
    }
  }, { signal });

  function undo() {
    if (!undoStack.length) return;
    redoStack.push(JSON.stringify({ graph, positions, casePorts }));
    applySnapshot(undoStack.pop());
    selected = null;
    afterMutation();
  }
  function redo() {
    if (!redoStack.length) return;
    undoStack.push(JSON.stringify({ graph, positions, casePorts }));
    applySnapshot(redoStack.pop());
    selected = null;
    afterMutation();
  }

  async function renderTriggersPanel() {
    try {
      const defs = await triggers.listTriggers({ userId: "local", workflowId });
      const history = await eventBus.listHistory({ userId: "local", limit: 20 });
      triggersPanel.replaceChildren(el("h2", null, tr("triggers")));
      if (!defs.length) triggersPanel.appendChild(el("p", "muted", tr("noTriggers")));
      for (const def of defs) {
        const card = el("section", "card");
        const head = el("div", "row-between");
        head.append(el("strong", null, def.name || def.type),
          el("span", "pill pill-draft", def.enabled ? tr("triggerEnabled") : tr("triggerDisabled")));
        card.appendChild(head);
        const when = (def.state && def.state.nextRunAt) || (def.state && def.state.nextPollAt) || "—";
        card.appendChild(el("p", "muted",
          def.type + " · " + tr("nextRun") + ": " + String(when) +
          ((def.state && def.state.lastRunAt) ? " · " + tr("lastRun") + ": " + def.state.lastRunAt : "") +
          (def.webhookPath ? "\n" + tr("webhookUrlPath") + ": " + def.webhookPath : "")));
        if (def.state && def.state.lastError) card.appendChild(el("p", "muted", tr("lastError") + ": " + def.state.lastError));
        const row = el("div", "btn-row");
        const toggle = el("button", "btn small", def.enabled ? tr("disableTrigger") : tr("enableTrigger")); toggle.type = "button";
        toggle.setAttribute("aria-pressed", def.enabled ? "true" : "false");
        toggle.addEventListener("click", async () => {
          await triggers.setEnabled(def.id, !def.enabled, { userId: "local" });
          renderTriggersPanel();
        }, { signal });
        row.appendChild(toggle);
        card.appendChild(row);
        triggersPanel.appendChild(card);
      }
      triggersPanel.appendChild(el("h3", null, tr("eventHistory")));
      if (!history.length) triggersPanel.appendChild(el("p", "muted", tr("noEvents")));
      for (const ev of history) {
        triggersPanel.appendChild(el("p", "muted", String(ev.receivedAt || "").slice(0, 16).replace("T", " ") + " · " + ev.type + " · " + ev.status));
      }
      triggersPanel.appendChild(el("p", "muted", tr("localEventsNote")));
    } catch (e) {
      triggersPanel.textContent = String(e && e.message || e);
    }
  }
  triggersBtn.addEventListener("click", () => {
    triggersPanel.hidden = !triggersPanel.hidden;
    if (!triggersPanel.hidden) renderTriggersPanel();
  }, { signal });

  // Local device events (foreground only; Android background limits apply).
  const onOnline = () => { triggers.publishLocalEvent({ type: "network.online", payload: { online: true } }).catch(() => {}); };
  const onOffline = () => { triggers.publishLocalEvent({ type: "network.offline", payload: { online: false } }).catch(() => {}); };
  window.addEventListener("online", onOnline, { signal });
  window.addEventListener("offline", onOffline, { signal });
  const onVis = () => {
    if (document.visibilityState === "visible") triggers.publishLocalEvent({ type: "app.foreground", payload: {} }).catch(() => {});
  };
  document.addEventListener("visibilitychange", onVis, { signal });

  renderPalette();
  renderCanvas();
  renderInspector();
  renderErrors(currentErrors());
}

function routeInfo() {
  try { return globalThis.FCApp ? globalThis.FCApp.parseRoute(location.hash) : null; }
  catch { return null; }
}
function ensureMount() {
  const r = routeInfo();
  if (r && r.name === "workflow-build") {
    const root = document.getElementById("builder-root");
    if (root && (!active || active.workflowId !== r.id || active.root !== root)) {
      mountBuilder(r.id).catch((e) => {
        const b = document.getElementById("builder-root");
        if (b) b.textContent = String((e && e.message) || e);
      });
    }
  } else if (active) {
    active.abort.abort();
    active = null;
  }
}
window.addEventListener("hashchange", ensureMount);
document.addEventListener("DOMContentLoaded", ensureMount);
ensureMount();
