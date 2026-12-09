// Phase-7 close-out: the esbuild (wrangler-equivalent) Worker bundle
// really contains the MCP SDK transport (no stub), imports cleanly,
// serves /health, runs plugin routes, and discovers/calls tools on a
// REAL local SDK MCP server through the BUNDLED gateway.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { InMemoryStore, samplePluginPackages } from "../core/index.js";
import { sha256HexNode, randomMasterKey } from "../core/crypto-node.js";

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

const bundlePath = new URL("../worker-cloudflare/dist/worker-esbuild.js", import.meta.url).pathname;
let bundled = null;
async function loadBundle() {
  if (!bundled) bundled = await import(bundlePath + "?v=" + Date.now());
  return bundled;
}
function buildServer() {
  const server = new McpServer({ name: "phase7-bundle-server", version: "1.0.0" });
  server.tool("greet", "Greet", {}, async () => ({ content: [{ type: "text", text: "hello from bundled sdk" }] }));
  server.resource("status", "fake://status", async () => ({ contents: [{ uri: "fake://status", text: "ok" }] }));
  server.prompt("daily", "Daily", async () => ({ messages: [{ role: "user", content: { type: "text", text: "hi" } }] }));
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
let mcpServer = null;

test("bundle: esbuild output includes SDK transport, no stub text", async () => {
  execFileSync(process.execPath, ["tools/build-worker-esbuild.mjs"], { cwd: new URL("../../", import.meta.url).pathname, encoding: "utf8" });
  const text = readFileSync(bundlePath, "utf8");
  assert.ok(text.includes("StreamableHTTPClientTransport"), "SDK client transport bundled");
  assert.ok(!text.includes("sdk transport requires bundled deployment"), "no Phase-6 stub in esbuild bundle");
  assert.ok(text.length > 400000, "bundle is substantial (" + text.length + ")");
});

test("bundle: worker health + plugin routes work in the bundled module", async () => {
  const worker = await loadBundle();
  const store = new InMemoryStore();
  const env = {
    MEMORY_STORE: store,
    MASTER_KEY_B64: Buffer.from(randomMasterKey()).toString("base64"),
    INSTALL_TOKEN_HASH: await sha256HexNode("install-secret"),
    TASK_QUEUE: { messages: [], async send(m) { this.messages.push(m); } },
  };
  const health = await worker.default.fetch(new Request("https://w.example/health"), env);
  assert.equal(health.status, 200);
  const auth = { authorization: "Bearer install-secret", "content-type": "application/json" };
  const catalog = await worker.default.fetch(new Request("https://w.example/plugins/catalog"), env);
  assert.equal(catalog.status, 401); // catalog requires auth too
  const [sample] = await samplePluginPackages(sha256HexNode);
  const installRes = await worker.default.fetch(new Request("https://w.example/plugins/install", {
    method: "POST", headers: auth, body: JSON.stringify(sample),
  }), env);
  assert.equal(installRes.status, 201, await installRes.clone().text());
  const list = await worker.default.fetch(new Request("https://w.example/plugins", { headers: auth }), env);
  const listBody = await list.json();
  assert.ok(listBody.plugins.some((p) => p.id === sample.manifest.id));
  const catRes = await worker.default.fetch(new Request("https://w.example/plugins/catalog?q=transform", { headers: auth }), env);
  const catBody = await catRes.json();
  assert.ok(catBody.plugins.length >= 1 && catBody.plugins[0].id.includes("transform"));
});

test("bundle: bundled gateway discovers & calls real SDK server (no stub)", async () => {
  const worker = await loadBundle();
  if (!mcpServer) mcpServer = await startServer();
  const store = new InMemoryStore();
  const env = {
    MEMORY_STORE: store,
    MASTER_KEY_B64: Buffer.from(randomMasterKey()).toString("base64"),
    INSTALL_TOKEN_HASH: await sha256HexNode("install-secret"),
    ALLOW_PRIVATE_HOSTS_FOR_TEST: "1",
  };
  const core = worker.createCore(env);
  const bridge = await core.gateway.registerBridge({ name: "bundled-sdk", url: mcpServer.url });
  const disc = await core.gateway.discover(bridge.id);
  assert.ok(disc.tools.some((t) => t.name === "greet"), "discovered greet via bundled SDK: " + JSON.stringify(disc.tools.map((t) => t.name)));
  await core.gateway.setToolEnabled(bridge.id, "greet", true);
  const res = await core.gateway.callTool(bridge.id, "greet", {}, { actor: "test" });
  assert.equal(res.status, "ok");
  assert.match(res.text, /hello from bundled sdk/);
});

test("bundle: concat single-file bundle still builds (documented SDK stub)", async () => {
  execFileSync(process.execPath, ["tools/build-worker-bundle.mjs"], { cwd: new URL("../../", import.meta.url).pathname, encoding: "utf8" });
  const text = readFileSync(new URL("../worker-cloudflare/dist/worker.js", import.meta.url).pathname, "utf8");
  assert.ok(text.includes("createPluginRegistry") || text.includes("plugin"), "concat bundle includes plugins");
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
if (mcpServer && mcpServer.server) await new Promise((r) => mcpServer.server.close(r));
console.log("\n" + passed + "/" + tests.length + " phase7-bundle tests passed");
if (failures.length) { console.error("FAILED: " + failures.join(", ")); process.exit(1); }
