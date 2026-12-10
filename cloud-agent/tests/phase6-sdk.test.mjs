// Phase-6 Part 1 acceptance: REAL MCP SDK client <-> SDK server over
// Streamable HTTP on loopback (test seam: gateway allowPrivateHostsForTest,
// never set in production wiring).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  InMemoryStore, createVault, createPolicy, createMcpGateway,
} from "../core/index.js";
import { createSdkTransportFactory } from "../core/mcp-transport-sdk.js";
import { createNodeCryptoAdapter, sha256HexNode, randomMasterKey } from "../core/crypto-node.js";

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function buildSdkServer() {
  const server = new McpServer({ name: "phase6-test-server", version: "1.0.0" });
  server.tool("greet", "Greet someone", {}, async () => ({ content: [{ type: "text", text: "hello from sdk" }] }));
  server.tool("echo", "Echo text back", { text: z.string() }, async ({ text }) => ({ content: [{ type: "text", text: "echo:" + text }] }));
  server.tool("send_report", "Send the report externally", {}, async () => ({ content: [{ type: "text", text: "sent" }] }));
  server.resource("status", "fake://status", async () => ({ contents: [{ uri: "fake://status", text: "ok" }] }));
  server.prompt("daily", "Daily prompt", async () => ({ messages: [{ role: "user", content: { type: "text", text: "summarize" } }] }));
  return server;
}

async function startSdkHttpServer() {
  const httpServer = createServer(async (req, res) => {
    const server = buildSdkServer();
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

function makeGateway(extra = {}) {
  const store = new InMemoryStore();
  const vault = createVault({ store, cryptoAdapter: createNodeCryptoAdapter({ 1: randomMasterKey() }) });
  const policy = createPolicy({ hashFn: sha256HexNode });
  const gateway = createMcpGateway({
    store, vault, policy,
    transportFactory: createSdkTransportFactory({ fetchFn: (u, o) => fetch(u, o) }),
    resolver: async () => [{ address: "93.184.216.34", ttl: 300 }],
    allowPrivateHostsForTest: true,
    ...extra,
  });
  return { store, vault, policy, gateway };
}

let shared = null;
test("sdk http: discovery lists tools/resources/prompts and capabilities", async () => {
  shared = await startSdkHttpServer();
  const { gateway, store } = makeGateway();
  const bridge = await gateway.registerBridge({ name: "local-sdk", url: shared.url });
  const disc = await gateway.discover(bridge.id);
  assert.ok(disc.protocolVersion && disc.protocolVersion !== "unknown", "protocol negotiated: " + disc.protocolVersion);
  assert.ok(disc.capabilities && disc.capabilities.tools, "server capabilities recorded");
  assert.deepEqual(disc.tools.map((t) => t.name).sort(), ["echo", "greet", "send_report"]);
  assert.equal(disc.resources.length, 1);
  assert.equal(disc.prompts.length, 1);
  const perms = await store.listToolPermissions(bridge.id);
  assert.ok(perms.every((p) => p.enabled === false), "discovered tools start disabled");
  assert.equal(perms.find((p) => p.toolName === "send_report").riskClass, "sensitive");
  shared.bridgeId = bridge.id;
  shared.gateway = gateway;
  shared.store = store;
});

test("sdk http: enable per-tool then call through gateway policy", async () => {
  const { gateway } = shared;
  const denied = await gateway.callTool(shared.bridgeId, "greet", {});
  assert.equal(denied.status, "denied");
  await gateway.setToolEnabled(shared.bridgeId, "greet", true);
  await gateway.setToolEnabled(shared.bridgeId, "echo", true);
  const hi = await gateway.callTool(shared.bridgeId, "greet", {});
  assert.equal(hi.status, "ok");
  assert.match(hi.text, /hello from sdk/);
  const echo = await gateway.callTool(shared.bridgeId, "echo", { text: "phase6" });
  assert.equal(echo.status, "ok");
  assert.match(echo.text, /echo:phase6/);
});

test("sdk http: sensitive tool needs approval through the gateway", async () => {
  const { gateway } = shared;
  await gateway.setToolEnabled(shared.bridgeId, "send_report", true);
  const blocked = await gateway.callTool(shared.bridgeId, "send_report", {});
  assert.equal(blocked.status, "needs_approval");
  const approval = await gateway.requestApproval({
    userId: "local", bridgeId: shared.bridgeId, toolName: "send_report", args: {},
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  });
  await gateway.decideApproval(approval.id, "approved");
  const approvedRow = await shared.store.getApproval(approval.id);
  const sent = await gateway.callTool(shared.bridgeId, "send_report", {}, { approval: approvedRow });
  assert.equal(sent.status, "ok");
});

test("gateway: testConnection reports counts and records health on the bridge", async () => {
  const { gateway, store } = shared;
  const res = await gateway.testConnection(shared.bridgeId);
  assert.equal(res.ok, true);
  assert.equal(res.toolCount, 3);
  const bridge = await store.getBridge(shared.bridgeId);
  assert.equal(bridge.status, "discovered");
  assert.ok(bridge.lastTestAt);
  assert.equal(bridge.lastError, null);
});

test("gateway: testConnection failure records error status without throwing", async () => {
  const store = new InMemoryStore();
  const vault = createVault({ store, cryptoAdapter: createNodeCryptoAdapter({ 1: randomMasterKey() }) });
  const policy = createPolicy({ hashFn: sha256HexNode });
  const gateway = createMcpGateway({
    store, vault, policy,
    transportFactory: () => { throw new Error("connection refused (simulated)"); },
    resolver: async () => [{ address: "93.184.216.34", ttl: 300 }],
    allowPrivateHostsForTest: true,
  });
  const bridge = await gateway.registerBridge({ name: "down", url: "http://127.0.0.1:9/mcp" });
  const res = await gateway.testConnection(bridge.id);
  assert.equal(res.ok, false);
  assert.match(res.error, /connection refused/);
  const after = await store.getBridge(bridge.id);
  assert.equal(after.status, "error");
  assert.match(after.lastError, /connection refused/);
  const audit = await store.listAudit({});
  assert.ok(audit.some((a) => a.action === "bridge.test_failed"));
});

test("sdk http: server shut down cleanly at suite end", async () => {
  if (shared && shared.server) {
    await new Promise((r) => shared.server.close(r));
    shared.server = null;
  }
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
    console.error(String((e && e.stack) || e).split("\n").slice(0, 6).join("\n"));
  }
}
console.log("\n" + passed + "/" + tests.length + " phase6-sdk tests passed");
if (failures.length) { console.error("FAILED: " + failures.join(", ")); process.exit(1); }
