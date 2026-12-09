// Minimal Streamable HTTP MCP transport for the browser/WebView.
// The authoritative SDK transport lives in cloud-agent/core/
// mcp-transport-sdk.js (Node/Worker bundling); this browser variant
// implements the same gateway transport interface over fetch so the
// device can test/discover bridges in the foreground. Loopback HTTP
// bridges are allowed only when the page itself is served from a
// local origin (dev/emulator); production cloud calls use the
// worker's SDK transport behind the SSRF guard.

export function isLocalOrigin() {
  try {
    const h = location.hostname;
    return h === "localhost" || h === "127.0.0.1" || h === "::1";
  } catch { return false; }
}

export function isLoopbackHttpUrl(urlString) {
  try {
    const u = new URL(String(urlString));
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(u.hostname.toLowerCase());
  } catch { return false; }
}

export async function browserDnsResolver(hostname) {
  const out = [];
  for (const type of ["A", "AAAA"]) {
    try {
      const r = await fetch("https://cloudflare-dns.com/dns-query?name=" + encodeURIComponent(hostname) + "&type=" + type, { headers: { accept: "application/dns-json" } });
      if (!r.ok) continue;
      const d = await r.json();
      for (const a of (d.Answer || [])) if (a.type === 1 || a.type === 28) out.push({ address: a.data, ttl: a.TTL });
    } catch { /* treat as no answer; gateway fails closed */ }
  }
  return out;
}

export function createFetchTransportFactory({ fetchFn = (u, o) => fetch(u, o), allowLoopbackHttp = false } = {}) {
  return (bridge, { credential } = {}) => {
    if (!allowLoopbackHttp && !String(bridge.url).startsWith("https://")) {
      throw new Error("bridge URL must be https (loopback http is allowed only from a local origin)");
    }
    let sessionId = null;
    let nextId = 1;
    let initialized = false;
    let initResult = null;

    async function rpc(method, params) {
      const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
      if (credential) headers.authorization = "Bearer " + credential;
      if (sessionId) headers["mcp-session-id"] = sessionId;
      const res = await fetchFn(bridge.url, {
        method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params: params || {} }),
      });
      const sid = res.headers && typeof res.headers.get === "function" ? res.headers.get("mcp-session-id") : null;
      if (sid) sessionId = sid;
      const ct = (res.headers && typeof res.headers.get === "function" && res.headers.get("content-type")) || "";
      let data = null;
      if (ct.includes("text/event-stream")) {
        const text = await res.text();
        for (const line of text.split("\n")) {
          if (!line.startsWith("data:")) continue;
          try { const m = JSON.parse(line.slice(5).trim()); if (m.id !== undefined) { data = m; break; } } catch { /* keep scanning */ }
        }
      } else if (res.status !== 202) {
        data = await res.json().catch(() => null);
      }
      if (!res.ok) throw new Error("mcp_http_" + res.status);
      if (data && data.error) throw new Error(data.error.message || "mcp_error");
      return data ? data.result : null;
    }
    async function notify(method, params) {
      try {
        const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
        if (sessionId) headers["mcp-session-id"] = sessionId;
        await fetchFn(bridge.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method, params: params || {} }) });
      } catch { /* notifications are best-effort */ }
    }
    async function ensure() {
      if (initialized) return;
      initResult = await rpc("initialize", {
        protocolVersion: "2025-11-25", capabilities: {},
        clientInfo: { name: "freelancer-ledger-app", version: "phase6-browser" },
      });
      initialized = true;
      await notify("notifications/initialized", {});
    }
    return {
      async initialize() {
        await ensure();
        return {
          protocolVersion: (initResult && initResult.protocolVersion) || "unknown",
          capabilities: (initResult && initResult.capabilities) || {},
          serverInfo: (initResult && initResult.serverInfo) || { name: "unknown", version: "unknown" },
        };
      },
      async listTools() {
        await ensure();
        const r = await rpc("tools/list", {});
        return ((r && r.tools) || []).map((t) => ({ name: t.name, description: t.description || "", inputSchema: t.inputSchema || { type: "object", properties: {} } }));
      },
      async listResources() {
        await ensure();
        const r = await rpc("resources/list", {});
        return ((r && r.resources) || []).map((x) => ({ uri: x.uri, name: x.name || x.uri, mimeType: x.mimeType || "text/plain" }));
      },
      async listPrompts() {
        await ensure();
        const r = await rpc("prompts/list", {});
        return ((r && r.prompts) || []).map((x) => ({ name: x.name, description: x.description || "" }));
      },
      async callTool(name, args) {
        await ensure();
        const r = await rpc("tools/call", { name, arguments: args || {} });
        return {
          content: ((r && r.content) || []).map((c) => c.type === "text" ? { type: "text", text: c.text || "" } : { type: c.type || "text", text: JSON.stringify(c) }),
          isError: !!(r && r.isError),
        };
      },
      async close() { initialized = false; sessionId = null; },
    };
  };
}
