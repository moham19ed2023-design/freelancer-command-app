// Phase-7 acceptance: plugin manifest validation, signature/integrity,
// compatibility, dependencies, lifecycle (install/update/disable/
// uninstall + rollback), declarative nodes through the shared Node
// Registry, agent tools, MCP bridge contributions, credential
// isolation, repos, and MCP discovery TTL. All offline fakes.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  InMemoryStore, createVault, createPolicy, createMcpGateway, createTaskService,
  createWorkflowEngine, createNodeRegistry, createAgentRegistry, createAgentRuntime,
  createProviderRegistry, createMockProvider, createPluginRegistry, validatePluginManifest,
  computePluginDigest, verifyPluginPackage, satisfiesPluginRange, comparePluginSemver,
  samplePluginPackages, PluginError,
} from "../core/index.js";
import { createNodeCryptoAdapter, sha256HexNode, randomMasterKey } from "../core/crypto-node.js";

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function baseManifest(patch = {}) {
  return {
    id: "com.test.echo-plugin",
    name: "Echo Plugin",
    publisher: "Test Publisher",
    version: "1.0.0",
    kind: "declarative",
    description: "Test declarative plugin",
    category: "test",
    compatibility: { platform: ">=1.0.0 <2.0.0" },
    permissions: ["nodes.execute"],
    contributions: {
      nodes: [{
        type: "com.test.echo-plugin.copy",
        description: "Copy a field",
        riskClass: "draft",
        ports: ["main", "error"],
        parameters: { assignments: { type: "object", required: true } },
        handler: { kind: "set", assignments: {} },
      }],
    },
    ...patch,
  };
}
async function signed(manifest, sign = true) {
  return { manifest, signature: sign ? await computePluginDigest(manifest, sha256HexNode) : null };
}
function fakeHttpFetch(calls) {
  return async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET", headers: init.headers || {} });
    return {
      ok: true, status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({ pong: true, url: String(url) }),
      json: async () => ({ pong: true }),
    };
  };
}
function makeWorld(opts = {}) {
  const store = new InMemoryStore();
  const vault = createVault({ store, cryptoAdapter: createNodeCryptoAdapter({ 1: randomMasterKey() }) });
  const policy = createPolicy({ hashFn: sha256HexNode });
  const nodeRegistry = createNodeRegistry();
  const httpCalls = [];
  let discoverNow = new Date("2026-12-09T00:00:00.000Z").toISOString();
  const gateway = createMcpGateway({
    store, vault, policy, now: () => discoverNow, allowPrivateHostsForTest: true,
    transportFactory: () => ({
      async initialize() { return { protocolVersion: "2025-11-25", capabilities: {}, serverInfo: { name: "fake", version: "1" } }; },
      async listTools() { return [{ name: "ping", description: "Ping", inputSchema: { type: "object" } }]; },
      async listResources() { return []; },
      async listPrompts() { return []; },
      async callTool() { return { content: [{ type: "text", text: "pong" }] }; },
      async close() {},
    }),
  });
  const plugins = createPluginRegistry({
    store, nodeRegistry, policy, vault, mcpGateway: gateway,
    sha256HexFn: sha256HexNode, fetchFn: fakeHttpFetch(httpCalls),
    allowPrivateHostsForTest: false,
    requireSignature: !!opts.requireSignature,
  });
  const tasks = createTaskService({ store });
  const providers = createProviderRegistry();
  const agentRegistry = createAgentRegistry({ store });
  const runtime = createAgentRuntime({ store, registry: agentRegistry, policy, vault, providers, mcpGateway: gateway, pluginRegistry: plugins });
  const engine = createWorkflowEngine({ store, taskService: tasks, hashFn: sha256HexNode, nodeRegistry, mcpGateway: gateway, agentRuntime: runtime, pluginRegistry: plugins });
  return { store, vault, policy, nodeRegistry, gateway, plugins, engine, tasks, runtime, agentRegistry, providers, httpCalls, setNow: (v) => { discoverNow = v; } };
}
const conn = (spec) => {
  const o = {};
  for (const [f, ps] of Object.entries(spec)) { o[f] = {}; for (const [p, ts] of Object.entries(ps)) o[f][p] = [[{ node: ts[0], type: "main", index: 0 }]]; }
  return o;
};
const N = (id, type, parameters = {}) => ({ id, type, typeVersion: 1, parameters });

test("manifest: validation catches bad id/version/namespace/forbidden permission/empty", () => {
  assert.equal(validatePluginManifest(baseManifest()).ok, true);
  assert.equal(validatePluginManifest(baseManifest({ id: "Bad ID!" })).ok, false);
  assert.equal(validatePluginManifest(baseManifest({ version: "1.0" })).ok, false);
  const badNs = baseManifest();
  badNs.contributions.nodes[0].type = "other.plugin.copy";
  assert.ok(validatePluginManifest(badNs).errors.some((e) => e.code === "node_namespace"));
  const badPerm = baseManifest({ permissions: ["finance.read"] });
  assert.ok(validatePluginManifest(badPerm).errors.some((e) => e.code === "forbidden_permission"));
  const unknownPerm = baseManifest({ permissions: ["fly.rocket"] });
  assert.ok(validatePluginManifest(unknownPerm).errors.some((e) => e.code === "unknown_permission"));
  assert.equal(validatePluginManifest(baseManifest({ contributions: { nodes: [] } })).ok, false);
  const codeKind = validatePluginManifest(baseManifest({ kind: "code" }));
  assert.equal(codeKind.ok, true); // validates, but install refuses (tested below)
});

test("semver: ranges ^ ~ >= exact * and compare", () => {
  assert.ok(satisfiesPluginRange("1.2.3", "^1.0.0"));
  assert.ok(!satisfiesPluginRange("2.0.0", "^1.0.0"));
  assert.ok(satisfiesPluginRange("1.2.9", "~1.2.0"));
  assert.ok(!satisfiesPluginRange("1.3.0", "~1.2.0"));
  assert.ok(satisfiesPluginRange("1.5.0", ">=1.0.0 <2.0.0"));
  assert.ok(satisfiesPluginRange("3.1.0", "*"));
  assert.ok(satisfiesPluginRange("1.0.0", "1.0.0"));
  assert.ok(comparePluginSemver("1.1.0", "1.0.9") > 0);
});

test("signature: integrity ok, tamper rejected, unsigned rejected when required", async () => {
  const m = baseManifest();
  const pkg = await signed(m);
  assert.equal((await verifyPluginPackage(pkg, { sha256HexFn: sha256HexNode })).status, "integrity_only");
  const tampered = { manifest: { ...m, version: "9.9.9" }, signature: pkg.signature };
  assert.equal((await verifyPluginPackage(tampered, { sha256HexFn: sha256HexNode })).ok, false);

  const w1 = makeWorld({ requireSignature: true });
  await assert.rejects(() => w1.plugins.install({ manifest: m }), (e) => e.code === "signature_failed");
  assert.equal(await w1.store.getPluginInstall(m.id), null);
  assert.equal(w1.nodeRegistry.has("com.test.echo-plugin.copy"), false);

  const w2 = makeWorld();
  await assert.rejects(
    () => w2.plugins.install(tampered),
    (e) => e.code === "signature_failed");
  assert.equal(await w2.store.getPluginInstall(m.id), null);
});

test("install: code plugins deferred, incompatible platform and missing deps rejected", async () => {
  const w = makeWorld();
  await assert.rejects(
    async () => w.plugins.install(await signed(baseManifest({ kind: "code" }))),
    (e) => e.code === "code_plugins_deferred");
  const incompat = baseManifest({ id: "com.test.old", compatibility: { platform: "<1.0.0" } });
  incompat.contributions.nodes[0].type = "com.test.old.copy";
  await assert.rejects(async () => w.plugins.install(await signed(incompat)), (e) => e.code === "incompatible_platform");

  const dependent = baseManifest({
    id: "com.test.needs-dep", dependencies: [{ id: "com.test.echo-plugin", range: "^1.0.0" }],
  });
  dependent.contributions.nodes[0].type = "com.test.needs-dep.copy";
  await assert.rejects(async () => w.plugins.install(await signed(dependent)), (e) => e.code === "dependency_missing");
  await w.plugins.install(await signed(baseManifest()));
  const okInstall = await w.plugins.install(await signed(dependent));
  assert.equal(okInstall.id, "com.test.needs-dep");
  assert.ok(w.nodeRegistry.has("com.test.echo-plugin.copy"));
});

test("workflow: declarative plugin node runs through shared registry; disable removes it", async () => {
  const w = makeWorld();
  await w.plugins.install(await signed(baseManifest()));
  assert.ok(w.engine.listNodeTypes().some((n) => n.type === "com.test.echo-plugin.copy"));
  const graph = {
    name: "plugin-wf",
    nodes: [
      N("t", "trigger.manual"),
      N("p", "com.test.echo-plugin.copy", { assignments: { copied: "$json.name" } }),
    ],
    connections: conn({ t: { main: ["p"] } }),
  };
  const wf = await w.engine.createWorkflow({ graph });
  const done = await w.engine.runExecution((await w.engine.createExecution({ workflowId: wf.workflow.id, triggerInput: { name: "Ada" } })).id);
  assert.equal(done.status, "succeeded");
  assert.equal(done.state.vars.copied, "Ada");

  await w.plugins.setEnabled("com.test.echo-plugin", false);
  assert.equal(w.nodeRegistry.has("com.test.echo-plugin.copy"), false);
  await assert.rejects(() => w.engine.createWorkflow({ graph }), /unknown_node_type/);
  await w.plugins.setEnabled("com.test.echo-plugin", true);
  assert.ok(w.nodeRegistry.has("com.test.echo-plugin.copy"));
});

test("workflow: http plugin node is permission-gated and SSRF-safe", async () => {
  const w = makeWorld();
  const [httpPkg] = (await samplePluginPackages(sha256HexNode)).filter((p) => p.manifest.id.includes("sample-http"));
  await w.plugins.install(httpPkg, { grantedPermissions: ["nodes.execute"] }); // http.request NOT granted
  const graph = {
    name: "http-denied",
    nodes: [N("t", "trigger.manual"), N("h", "com.freelancerledger.sample-http.fetch", { urlExpression: "'https://api.example.com/ping'" })],
    connections: conn({ t: { main: ["h"] } }),
  };
  const wf = await w.engine.createWorkflow({ graph });
  const done = await w.engine.runExecution((await w.engine.createExecution({ workflowId: wf.workflow.id, triggerInput: {} })).id);
  assert.equal(done.status, "failed");
  assert.match(done.error.message, /permission denied/);
  assert.equal(w.httpCalls.length, 0);

  // Fresh world with permission granted: node executes via guarded fetch stub.
  const w2 = makeWorld();
  await w2.plugins.install(httpPkg);
  const wf2 = await w2.engine.createWorkflow({ graph: { ...graph, name: "http-ok" } });
  const done2 = await w2.engine.runExecution((await w2.engine.createExecution({ workflowId: wf2.workflow.id, triggerInput: {} })).id);
  assert.equal(done2.status, "succeeded");
  assert.equal(done2.state.item.json.http.data.pong, true);
  assert.equal(w2.httpCalls.length, 1);
});

test("lifecycle: update requires newer version; failed update rolls back", async () => {
  const w = makeWorld();
  await w.plugins.install(await signed(baseManifest()));
  await assert.rejects(
    async () => w.plugins.update("com.test.echo-plugin", await signed(baseManifest({ version: "1.0.0" }))),
    (e) => e.code === "version_not_newer");

  // Sabotage: pre-register a conflicting provider under the v2 node type.
  const v2 = baseManifest({ version: "1.1.0" });
  v2.contributions.nodes[0].type = "com.test.echo-plugin.copy_v2";
  w.nodeRegistry.register("com.test.echo-plugin.copy_v2", { handler: async () => ({ item: { json: {} } }) });
  await assert.rejects(
    async () => w.plugins.update("com.test.echo-plugin", await signed(v2)),
    (e) => e.code === "node_type_conflict");
  const rec = await w.store.getPluginInstall("com.test.echo-plugin");
  assert.equal(rec.version, "1.0.0"); // untouched after rollback
  assert.equal(w.nodeRegistry.get("com.test.echo-plugin.copy").pluginId, "com.test.echo-plugin");

  const v3 = baseManifest({ version: "1.2.0" });
  const updated = await w.plugins.update("com.test.echo-plugin", await signed(v3));
  assert.equal(updated.version, "1.2.0");
  assert.ok(updated.history.some((h) => h.action === "updated" && h.to === "1.2.0"));
});

test("mcp contribution: bridge registered on install, removed on uninstall", async () => {
  const w = makeWorld();
  const m = baseManifest({
    id: "com.test.mcp-pack",
    permissions: ["nodes.execute", "mcp.call"],
    contributions: {
      nodes: baseManifest().contributions.nodes.map((n) => ({ ...n, type: "com.test.mcp-pack.copy" })),
      mcpBridges: [{ name: "Pack Bridge", url: "https://mcp.example.com/mcp", authKind: "none" }],
    },
  });
  await w.plugins.install(await signed(m));
  const bridges = await w.store.listBridges();
  assert.equal(bridges.length, 1);
  assert.match(bridges[0].name, /Pack Bridge/);
  await w.plugins.uninstall("com.test.mcp-pack");
  assert.equal((await w.store.listBridges()).length, 0);
  assert.equal(await w.store.getPluginInstall("com.test.mcp-pack"), null);
});

test("agent: plugin tool available via allowlist, executes, sensitive needs approval", async () => {
  const w = makeWorld();
  const m = baseManifest({
    id: "com.test.agent-pack",
    permissions: ["nodes.execute", "agents.use"],
    contributions: {
      nodes: [],
      agentTools: [{
        name: "com.test.agent-pack.echo",
        description: "Echo text field",
        riskClass: "draft",
        parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
        handler: { kind: "set", assignments: { echoed: "$json.text" } },
      }, {
        name: "com.test.agent-pack.send_it",
        description: "Send it externally",
        riskClass: "sensitive",
        parameters: { type: "object", properties: { text: { type: "string" } }, required: [] },
        handler: { kind: "set", assignments: { sent: "$json.text" } },
      }],
    },
  });
  await w.plugins.install(await signed(m));
  const echoTool = "com.test.agent-pack.echo";
  await w.agentRegistry.register({
    id: "agent-plugin", name: "Plugin User", specialty: "automation", providerId: "mock-p",
    toolAllowlist: [echoTool], memoryScope: "none",
  });
  const mock = createMockProvider([{ toolCalls: [{ id: "1", name: echoTool, args: { text: "hello-plugin" } }] }, { text: "done" }]);
  w.providers.register("mock-p", mock);
  const res = await w.runtime.runAgent({ agentId: "agent-plugin", context: { request: "echo" } });
  assert.equal(res.status, "succeeded");
  assert.match(mock.calls[1].messages.at(-1).content, /hello-plugin/);

  // Sensitive plugin tool: needs approval first, then executes with bound approval.
  const sendTool = "com.test.agent-pack.send_it";
  await w.agentRegistry.update("agent-plugin", { toolAllowlist: [sendTool] });
  const mock2 = createMockProvider([{ toolCalls: [{ id: "2", name: sendTool, args: { text: "go" } }] }]);
  w.providers.register("mock-p", mock2);
  const first = await w.runtime.runAgent({ agentId: "agent-plugin", context: { request: "send" } });
  assert.equal(first.status, "needs_approval");
  const approval = { toolName: sendTool, status: "approved", payloadHash: first.payloadHash, expiresAt: new Date(Date.now() + 3600000).toISOString() };
  const mock3 = createMockProvider([{ toolCalls: [{ id: "3", name: sendTool, args: { text: "go" } }] }, { text: "sent" }]);
  w.providers.register("mock-p", mock3);
  const second = await w.runtime.runAgent({ agentId: "agent-plugin", context: { request: "send" }, approval });
  assert.equal(second.status, "succeeded");
  assert.match(mock3.calls[1].messages.at(-1).content, /"sent":"go"|sent.*go/);
});

test("isolation: plugin credential never leaks to executions/audit; uninstall cascades", async () => {
  const w = makeWorld();
  await w.plugins.install(await signed(baseManifest()));
  const CANARY = "PLUGIN-CANARY-123";
  const cred = await w.vault.put("plugin", "com.test.echo-plugin", "plugin key", CANARY);
  const graph = {
    name: "iso-wf",
    nodes: [N("t", "trigger.manual"), N("p", "com.test.echo-plugin.copy", { assignments: { copied: "$json.name" } })],
    connections: conn({ t: { main: ["p"] } }),
  };
  const wf = await w.engine.createWorkflow({ graph });
  const done = await w.engine.runExecution((await w.engine.createExecution({ workflowId: wf.workflow.id, triggerInput: { name: "Bob" } })).id);
  assert.equal(done.status, "succeeded");
  assert.ok(!JSON.stringify(done).includes(CANARY));
  assert.ok(!JSON.stringify(await w.store.listAudit({})).includes(CANARY));
  await w.plugins.uninstall("com.test.echo-plugin");
  assert.equal(await w.store.getCredential(cred.id), null);
});

test("repos: add/list/fetch catalog with signature status, remove", async () => {
  const store = new InMemoryStore();
  const calls = [];
  const manifest = baseManifest();
  const pkg = await signed(manifest);
  const plugins = createPluginRegistry({
    store, nodeRegistry: createNodeRegistry(), sha256HexFn: sha256HexNode,
    fetchFn: async (url) => { calls.push(String(url)); return { ok: true, status: 200, json: async () => ({ plugins: [pkg] }) }; },
  });
  const repo = await plugins.addRepo({ name: "Test Repo", url: "https://mcp.example.com/plugins-index.json" });
  assert.equal((await plugins.listRepos()).length, 1);
  const catalog = await plugins.fetchRepoCatalog(repo.id);
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0].id, "com.test.echo-plugin");
  assert.equal(catalog[0].signatureStatus, "integrity_only");
  assert.equal(catalog[0].installed, false);
  await plugins.removeRepo(repo.id);
  assert.equal((await plugins.listRepos()).length, 0);
});

test("discovery TTL: cached within maxAge, refetched after expiry", async () => {
  const w = makeWorld();
  const bridge = await w.gateway.registerBridge({ name: "ttl", url: "https://mcp.example.com/mcp" });
  const first = await w.gateway.getDiscoveryCached(bridge.id, { maxAgeMs: 60000 });
  assert.equal(first.discovery.tools.length, 1);
  const second = await w.gateway.getDiscoveryCached(bridge.id, { maxAgeMs: 60000 });
  assert.equal(second.discovery.fetchedAt, first.discovery.fetchedAt);
  const fresh = await w.gateway.refreshDiscoveryIfStale(bridge.id, { maxAgeMs: 60000 });
  assert.equal(fresh.refreshed, false);
  w.setNow("2026-12-09T00:05:00.000Z"); // +5 min > 60s TTL
  const stale = await w.gateway.refreshDiscoveryIfStale(bridge.id, { maxAgeMs: 60000 });
  assert.equal(stale.refreshed, true);
  const after = await w.gateway.getDiscoveryCached(bridge.id, { maxAgeMs: 60000 });
  assert.equal(after.discovery.fetchedAt, "2026-12-09T00:05:00.000Z");
});

/* runner */
let passed = 0;
const failures = [];
for (const { name, fn } of tests) {
  try {
    await fn();
    passed++;
    console.log("ok - " + name);
  } catch (e) {
    failures.push(name);
    console.error("not ok - " + name);
    console.error(String((e && e.stack) || e).split("\n").slice(0, 8).join("\n"));
  }
}
console.log("\n" + passed + "/" + tests.length + " phase7-plugins tests passed");
if (failures.length) { console.error("FAILED: " + failures.join(", ")); process.exit(1); }
