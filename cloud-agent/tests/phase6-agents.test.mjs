// Phase-6 Part 3 acceptance: agents and workflow nodes calling real
// MCP tools through the gateway (SDK HTTP server on loopback).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  InMemoryStore, createVault, createPolicy, createMcpGateway,
  createAgentRegistry, createAgentRuntime, createProviderRegistry, createMockProvider,
  createTaskService, createWorkflowEngine,
} from "../core/index.js";
import { createSdkTransportFactory } from "../core/mcp-transport-sdk.js";
import { createNodeCryptoAdapter, sha256HexNode, randomMasterKey } from "../core/crypto-node.js";

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

const counts = { greet: 0, send_report: 0 };
function buildServer() {
  const server = new McpServer({ name: "phase6-agent-server", version: "1.0.0" });
  server.tool("greet", "Greet someone", {}, async () => { counts.greet++; return { content: [{ type: "text", text: "hello from sdk" }] }; });
  server.tool("send_report", "Send the report externally", {}, async () => { counts.send_report++; return { content: [{ type: "text", text: "sent" }] }; });
  server.resource("status", "fake://status", async () => ({ contents: [{ uri: "fake://status", text: "ok" }] }));
  server.prompt("daily", "Daily prompt", async () => ({ messages: [{ role: "user", content: { type: "text", text: "summarize" } }] }));
  return server;
}
async function startServer() {
  const httpServer = createServer(async (req, res) => {
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    await server.connect(transport);
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      try { await transport.handleRequest(req, res, body ? JSON.parse(body) : undefined); }
      catch { if (!res.headersSent) { res.writeHead(500); res.end(); } }
    });
  });
  await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
  return { server: httpServer, url: "http://127.0.0.1:" + httpServer.address().port + "/mcp" };
}

let shared = null;
function makeWorld(overrides = {}) {
  const store = new InMemoryStore();
  const vault = createVault({ store, cryptoAdapter: createNodeCryptoAdapter({ 1: randomMasterKey() }) });
  const policy = createPolicy({ hashFn: sha256HexNode });
  const gateway = createMcpGateway({
    store, vault, policy,
    transportFactory: createSdkTransportFactory({ fetchFn: (u, o) => fetch(u, o) }),
    resolver: async () => [{ address: "93.184.216.34", ttl: 300 }],
    allowPrivateHostsForTest: true,
  });
  const providers = createProviderRegistry();
  const registry = createAgentRegistry({ store });
  const runtime = createAgentRuntime({ store, registry, policy, vault, providers, mcpGateway: gateway, ...overrides });
  return { store, vault, policy, gateway, providers, registry, runtime };
}
async function setupBridge(world) {
  const bridge = await world.gateway.registerBridge({ name: "sdk-local", url: shared.url });
  await world.gateway.discover(bridge.id);
  return bridge;
}

test("agent: mcp read tool executes through gateway with allowlist", async () => {
  const w = makeWorld();
  const bridge = await setupBridge(w);
  await w.gateway.setToolEnabled(bridge.id, "greet", true);
  const greetName = "mcp:" + bridge.id + ":greet";
  const mock = createMockProvider([
    { toolCalls: [{ id: "1", name: greetName, args: {} }] },
    { text: "done" },
  ]);
  w.providers.register("mock-agent", mock);
  await w.registry.register({
    id: "agent-mcp", name: "MCP User", specialty: "automation", providerId: "mock-agent",
    toolAllowlist: [greetName], memoryScope: "none",
  });
  const before = counts.greet;
  const res = await w.runtime.runAgent({ agentId: "agent-mcp", context: { request: "greet" } });
  assert.equal(res.status, "succeeded");
  assert.equal(counts.greet, before + 1);
  assert.match(mock.calls[1].messages.at(-1).content, /hello from sdk/);
});

test("agent: sensitive mcp tool requires payload-bound approval", async () => {
  const w = makeWorld();
  const bridge = await setupBridge(w);
  await w.gateway.setToolEnabled(bridge.id, "send_report", true);
  const sendName = "mcp:" + bridge.id + ":send_report";
  await w.registry.register({
    id: "agent-sender", name: "Sender", specialty: "automation", providerId: "mock-agent",
    toolAllowlist: [sendName], memoryScope: "none",
  });
  const mock1 = createMockProvider([{ toolCalls: [{ id: "1", name: sendName, args: {} }] }]);
  w.providers.register("mock-agent", mock1);
  const before = counts.send_report;
  const first = await w.runtime.runAgent({ agentId: "agent-sender", context: { request: "send it" } });
  assert.equal(first.status, "needs_approval");
  assert.equal(counts.send_report, before);
  const approval = {
    toolName: sendName, status: "approved", payloadHash: first.payloadHash,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  };
  const mock2 = createMockProvider([
    { toolCalls: [{ id: "2", name: sendName, args: {} }] },
    { text: "sent done" },
  ]);
  w.providers.register("mock-agent", mock2);
  const second = await w.runtime.runAgent({ agentId: "agent-sender", context: { request: "send it" }, approval });
  assert.equal(second.status, "succeeded");
  assert.equal(counts.send_report, before + 1);
});

test("agent: disabled MCP tool is denied before reaching the server", async () => {
  const w = makeWorld();
  const bridge = await setupBridge(w);
  const greetName = "mcp:" + bridge.id + ":greet";
  await w.registry.register({
    id: "agent-dis", name: "Disabled Tester", specialty: "automation", providerId: "mock-agent",
    toolAllowlist: [greetName], memoryScope: "none",
  });
  const mock = createMockProvider([
    { toolCalls: [{ id: "1", name: greetName, args: {} }] },
    { text: "handled denial" },
  ]);
  w.providers.register("mock-agent", mock);
  const before = counts.greet;
  const res = await w.runtime.runAgent({ agentId: "agent-dis", context: { request: "greet" } });
  assert.equal(res.status, "succeeded");
  assert.equal(counts.greet, before);
  assert.match(mock.calls[1].messages.at(-1).content, /denied/);
});

test("workflow: mcp.tool node calls bridge; sensitive variant fails without approval", async () => {
  const w = makeWorld();
  const bridge = await setupBridge(w);
  await w.gateway.setToolEnabled(bridge.id, "greet", true);
  await w.gateway.setToolEnabled(bridge.id, "send_report", true);
  const tasks = createTaskService({ store: w.store });
  const engine = createWorkflowEngine({
    store: w.store, taskService: tasks, hashFn: sha256HexNode, mcpGateway: w.gateway,
  });
  const N = (id, type, parameters = {}) => ({ id, type, typeVersion: 1, parameters });
  const conn = (spec) => {
    const o = {};
    for (const [f, ps] of Object.entries(spec)) { o[f] = {}; for (const [p, ts] of Object.entries(ps)) o[f][p] = [[{ node: ts[0], type: "main", index: 0 }]]; }
    return o;
  };
  const g1 = {
    name: "mcp-node",
    nodes: [N("t", "trigger.manual"), N("m", "mcp.tool", { bridgeIdExpression: "'" + bridge.id + "'", toolNameExpression: "'greet'" }), N("s", "flow.set", { assignments: { greeted: "$json.mcpResult.text" } })],
    connections: conn({ t: { main: ["m"] }, m: { main: ["s"] } }),
  };
  const wf1 = await engine.createWorkflow({ graph: g1 });
  const done1 = await engine.runExecution((await engine.createExecution({ workflowId: wf1.workflow.id, triggerInput: {} })).id);
  assert.equal(done1.status, "succeeded");
  assert.equal(done1.state.vars.greeted, "hello from sdk");

  const g2 = {
    name: "mcp-node-sensitive",
    nodes: [N("t", "trigger.manual"), N("m", "mcp.tool", { bridgeIdExpression: "'" + bridge.id + "'", toolNameExpression: "'send_report'" })],
    connections: conn({ t: { main: ["m"] } }),
  };
  const before = counts.send_report;
  const wf2 = await engine.createWorkflow({ graph: g2 });
  const done2 = await engine.runExecution((await engine.createExecution({ workflowId: wf2.workflow.id, triggerInput: {} })).id);
  assert.equal(done2.status, "failed");
  assert.equal(done2.error.code, "mcp_needs_approval");
  assert.equal(counts.send_report, before);
});

test("isolation: bridge credential never reaches agent messages or audit", async () => {
  const w = makeWorld();
  const bridge = await setupBridge(w);
  await w.gateway.setToolEnabled(bridge.id, "greet", true);
  const CANARY = "BRIDGE-CANARY-777";
  const cred = await w.vault.put("mcp", bridge.id, "bridge key", CANARY);
  await w.store.putBridge({ ...(await w.store.getBridge(bridge.id)), credentialId: cred.id });
  const greetName = "mcp:" + bridge.id + ":greet";
  const mock = createMockProvider([
    { toolCalls: [{ id: "1", name: greetName, args: {} }] },
    { text: "done clean" },
  ]);
  w.providers.register("mock-agent", mock);
  await w.registry.register({
    id: "agent-iso", name: "Iso", specialty: "automation", providerId: "mock-agent",
    toolAllowlist: [greetName], memoryScope: "none",
  });
  const res = await w.runtime.runAgent({ agentId: "agent-iso", context: { request: "greet" } });
  assert.equal(res.status, "succeeded");
  assert.ok(!JSON.stringify(mock.calls).includes(CANARY));
  assert.ok(!JSON.stringify(res).includes(CANARY));
  assert.ok(!JSON.stringify(await w.store.listAudit({})).includes(CANARY));
});

/* runner */
let passed = 0;
const failures = [];
for (const { name, fn } of tests) {
  try {
    if (!shared) shared = await startServer();
    await fn();
    passed++;
    console.log("ok - " + name);
  } catch (e) {
    failures.push(name);
    console.error("not ok - " + name);
    console.error(String((e && e.stack) || e).split("\n").slice(0, 6).join("\n"));
  }
}
if (shared && shared.server) await new Promise((r) => shared.server.close(r));
console.log("\n" + passed + "/" + tests.length + " phase6-agent tests passed");
if (failures.length) { console.error("FAILED: " + failures.join(", ")); process.exit(1); }
