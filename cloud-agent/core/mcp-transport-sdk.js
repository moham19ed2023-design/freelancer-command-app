// Real MCP client transport backed by the official TypeScript SDK
// (@modelcontextprotocol/sdk, pinned exact in package.json).
// Implements the gateway transport interface:
//   initialize() / listTools() / listResources() / listPrompts() /
//   callTool(name, args) / close()
// Streamable HTTP is the supported remote transport. The SDK client
// negotiates protocol versions (stateless 2026-07-28 shape and the
// legacy sessionful fallback) against the server.
//
// Deployment note: this module is used in Node and in properly bundled
// Worker deployments (wrangler/esbuild resolves the SDK). The Phase-4
// single-file bundle substitutes a stub (see tools/build-worker-bundle.mjs).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

function withTimeout(promise, timeoutMs, label) {
  if (!timeoutMs) return promise;
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("mcp_timeout:" + label)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

export function createSdkTransport(bridge, { credential = null, fetchFn = null, timeoutMs = 30000, clientInfo = { name: "freelancer-ledger-agent", version: "phase6" } } = {}) {
  let client = null;
  let transport = null;
  let connectPromise = null;

  async function ensure() {
    if (client) return client;
    if (!connectPromise) {
      connectPromise = (async () => {
        client = new Client(clientInfo, { capabilities: {} });
        const headers = {};
        if (credential) headers.authorization = "Bearer " + credential;
        transport = new StreamableHTTPClientTransport(new URL(bridge.url), {
          requestInit: { headers },
          ...(fetchFn ? { fetch: fetchFn } : {}),
        });
        await withTimeout(client.connect(transport), timeoutMs, "connect");
        return client;
      })();
    }
    return connectPromise;
  }

  return {
    async initialize() {
      const c = await ensure();
      const caps = typeof c.getServerCapabilities === "function" ? (c.getServerCapabilities() || {}) : {};
      const info = typeof c.getServerVersion === "function" ? (c.getServerVersion() || {}) : {};
      return {
        protocolVersion: (transport && transport.protocolVersion) || "unknown",
        capabilities: caps,
        serverInfo: { name: info.name || "unknown", version: info.version || "unknown" },
      };
    },
    async listTools() {
      const c = await ensure();
      const r = await withTimeout(c.listTools(), timeoutMs, "listTools");
      return (r.tools || []).map((t) => ({ name: t.name, description: t.description || "", inputSchema: t.inputSchema || { type: "object", properties: {} } }));
    },
    async listResources() {
      const c = await ensure();
      const r = await withTimeout(c.listResources(), timeoutMs, "listResources");
      return (r.resources || []).map((x) => ({ uri: x.uri, name: x.name || x.uri, mimeType: x.mimeType || "text/plain" }));
    },
    async listPrompts() {
      const c = await ensure();
      const r = await withTimeout(c.listPrompts(), timeoutMs, "listPrompts");
      return (r.prompts || []).map((x) => ({ name: x.name, description: x.description || "" }));
    },
    async callTool(name, args) {
      const c = await ensure();
      const r = await withTimeout(c.callTool({ name, arguments: args || {} }), timeoutMs, "callTool");
      const content = (r.content || []).map((part) => {
        if (part && part.type === "text") return { type: "text", text: part.text || "" };
        return { type: (part && part.type) || "text", text: JSON.stringify(part) };
      });
      return { content, isError: !!r.isError };
    },
    async close() {
      if (client) { try { await client.close(); } catch { /* ignore */ } }
      client = null;
      transport = null;
      connectPromise = null;
    },
  };
}

export function createSdkTransportFactory(deps = {}) {
  return (bridge, opts = {}) => createSdkTransport(bridge, { ...deps, credential: opts.credential || deps.credential || null });
}
