// Local SDK MCP test server for browser E2E (loopback only, CORS open
// for the dev origin). Run: node tools/mcp-test-server.mjs [port]
// NOT shipped in the app; exists so the in-app MCP screen can be
// exercised against a real Streamable HTTP server.
import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const port = Number(process.argv[2] || 8932);

function buildServer() {
  const server = new McpServer({ name: "freelancer-ledger-test-mcp", version: "1.0.0" });
  server.tool("greet", "Greet someone", {}, async () => ({ content: [{ type: "text", text: "hello from sdk" }] }));
  server.tool("echo", "Echo text back", { text: z.string() }, async ({ text }) => ({ content: [{ type: "text", text: "echo:" + text }] }));
  server.tool("send_report", "Send the report externally", {}, async () => ({ content: [{ type: "text", text: "sent" }] }));
  server.resource("status", "fake://status", async () => ({ contents: [{ uri: "fake://status", text: "ok" }] }));
  server.prompt("daily", "Daily prompt", async () => ({ messages: [{ role: "user", content: { type: "text", text: "summarize" } }] }));
  return server;
}

const httpServer = createServer(async (req, res) => {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "content-type, authorization, mcp-session-id, mcp-protocol-version");
  res.setHeader("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("access-control-expose-headers", "mcp-session-id");
  if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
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
httpServer.listen(port, "127.0.0.1", () => console.log("mcp-test-server listening on http://127.0.0.1:" + port + "/mcp"));
