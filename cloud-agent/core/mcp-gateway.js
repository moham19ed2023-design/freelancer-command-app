// MCP Gateway: bridge registry, discovery, and policy-gated tool calls.
// Security posture: servers are untrusted, tools start disabled,
// credentials are per-bridge and origin-pinned, every call passes the
// Policy Engine, and results are capped + redacted before returning.
import { NotFoundError } from "./contracts.js";
import { newId } from "./util.js";
import { inferRiskClass } from "./policy.js";
import { validateBridgeUrl, assertHostPublic } from "./ssrf.js";
import { redactSecrets } from "./redact.js";
import { appendAudit } from "./tasks.js";

export const MAX_TOOL_OUTPUT_CHARS = 20000;

export function createMcpGateway({ store, vault = null, credentialGateway = null, policy, transportFactory, resolver, now = () => new Date().toISOString(), tokenRefresher = null, allowPrivateHostsForTest = false }) {
  if (typeof transportFactory !== "function") throw new Error("gateway requires a transportFactory");
  async function getBridgeOrThrow(bridgeId) {
    const b = await store.getBridge(bridgeId);
    if (!b) throw new NotFoundError("bridge not found: " + bridgeId);
    return b;
  }
  async function bridgeSecret(bridge) {
    if (!bridge.credentialId || !vault) return null;
    if (bridge.authKind === "oauth" && tokenRefresher) {
      try { return await tokenRefresher(bridge); } catch { return null; }
    }
    const kind = bridge.authKind === "oauth" ? "mcp_oauth" : "mcp";
    try {
      const plain = credentialGateway
        ? await credentialGateway.useCredential(bridge.credentialId, { ownerKind: kind, ownerId: bridge.id, callerId: "gateway", callerKind: "mcp-gateway", scope: "mcp:call" })
        : await vault.getPlaintext(bridge.credentialId, kind, bridge.id);
      if (bridge.authKind === "oauth") {
        try { const parsed = JSON.parse(plain); return parsed && parsed.accessToken ? parsed.accessToken : null; }
        catch { return null; }
      }
      return plain;
    } catch { return null; }
  }
  async function assertEgress(bridge) {
    if (allowPrivateHostsForTest) return; // tests only (loopback SDK servers)
    await assertHostPublic(new URL(bridge.url).hostname, resolver);
  }

  const gateway = {
    async registerBridge({ name, url, trustTier = "L0_unverified", authKind = "none", credentialId = null }) {
      const parsed = allowPrivateHostsForTest ? new URL(String(url)) : validateBridgeUrl(url);
      const bridge = {
        id: newId("bridge"), name: String(name || parsed.hostname), url: parsed.toString(),
        trustTier, authKind, credentialId: credentialId || null,
        enabled: true, status: "pending_test", lastTestAt: null, lastError: null,
        createdAt: now(), updatedAt: now(),
      };
      await store.putBridge(bridge);
      await appendAudit(store, { actor: "user", action: "bridge.registered", bridgeId: bridge.id, detail: { name: bridge.name, trustTier } }, { now });
      return bridge;
    },

    async discover(bridgeId) {
      const bridge = await getBridgeOrThrow(bridgeId);
      await assertEgress(bridge);
      const secret = await bridgeSecret(bridge);
      const transport = transportFactory(bridge, { credential: secret });
      let init, tools, resources, prompts;
      try {
        init = await transport.initialize();
        tools = await transport.listTools();
        // Resources/prompts are optional capabilities: a server without
        // them may answer Method Not Found — treat as empty, not fatal.
        const settled = await Promise.allSettled([transport.listResources(), transport.listPrompts()]);
        resources = settled[0].status === "fulfilled" ? settled[0].value : [];
        prompts = settled[1].status === "fulfilled" ? settled[1].value : [];
      } finally {
        if (transport.close) { try { await transport.close(); } catch { /* ignore */ } }
      }
      const discovery = {
        bridgeId, protocolVersion: init.protocolVersion, capabilities: init.capabilities,
        serverInfo: init.serverInfo, tools, resources, prompts, fetchedAt: now(),
      };
      await store.putDiscovery(bridgeId, discovery);
      const existing = new Map((await store.listToolPermissions(bridgeId)).map((p) => [p.toolName, p]));
      for (const tool of tools) {
        if (!existing.has(tool.name)) {
          await store.putToolPermission({
            bridgeId, toolName: tool.name, enabled: false,
            riskClass: inferRiskClass(tool.name, tool.description),
          });
        }
      }
      await store.putBridge({ ...bridge, status: "discovered", lastTestAt: now(), lastError: null, updatedAt: now() });
      await appendAudit(store, { actor: "system", action: "bridge.discovered", bridgeId, detail: { toolCount: tools.length, resourceCount: resources.length, protocolVersion: init.protocolVersion } }, { now });
      return discovery;
    },

    // Discovery cache with TTL (Phase 7 close-out of the Phase-6
    // limitation). Default max age 15 min; maxAgeMs<=0 always refetches.
    async getDiscoveryCached(bridgeId, { maxAgeMs = 15 * 60 * 1000 } = {}) {
      const cached = await store.getDiscovery(bridgeId);
      if (cached && maxAgeMs > 0) {
        const age = Date.parse(now()) - Date.parse(cached.fetchedAt || "");
        if (Number.isFinite(age) && age >= 0 && age < maxAgeMs) return { discovery: cached, stale: false };
      }
      const discovery = await gateway.discover(bridgeId);
      return { discovery, stale: false };
    },
    async refreshDiscoveryIfStale(bridgeId, { maxAgeMs = 15 * 60 * 1000 } = {}) {
      const cached = await store.getDiscovery(bridgeId);
      if (!cached) return { refreshed: false, reason: "no_cache" };
      const age = Date.parse(now()) - Date.parse(cached.fetchedAt || "");
      if (Number.isFinite(age) && age >= 0 && age < maxAgeMs) return { refreshed: false, reason: "fresh", ageMs: age };
      try {
        await gateway.discover(bridgeId);
        return { refreshed: true };
      } catch (e) {
        return { refreshed: false, reason: "discover_failed", error: String((e && e.message) || e) };
      }
    },

    async setToolEnabled(bridgeId, toolName, enabled, riskClass = null) {
      const perms = await store.listToolPermissions(bridgeId);
      const cur = perms.find((p) => p.toolName === toolName);
      if (!cur) throw new NotFoundError("tool permission not found: " + toolName);
      return store.putToolPermission({ ...cur, enabled: !!enabled, riskClass: riskClass || cur.riskClass });
    },
    async setBridgeEnabled(bridgeId, enabled) {
      const b = await getBridgeOrThrow(bridgeId);
      return store.putBridge({ ...b, enabled: !!enabled, updatedAt: now() });
    },
    async deleteBridge(bridgeId) {
      const b = await getBridgeOrThrow(bridgeId);
      if (b.credentialId && vault) {
        try { await vault.remove(b.credentialId, "mcp", b.id); } catch { /* store cascade also enforces */ }
      }
      await store.deleteBridge(bridgeId);
      await appendAudit(store, { actor: "user", action: "bridge.deleted", bridgeId }, { now });
    },

    async requestApproval({ userId, bridgeId, toolName, args = {}, expiresAt = null }) {
      const payloadHash = await policy.payloadHash(args);
      const approval = {
        id: newId("appr"), userId, bridgeId, toolName, payloadHash,
        status: "pending", expiresAt, createdAt: now(), decidedAt: null,
      };
      await store.insertApproval(approval);
      return approval;
    },
    async decideApproval(id, decision) {
      const cur = await store.getApproval(id);
      if (!cur) throw new NotFoundError("approval not found");
      return store.updateApproval(id, { status: decision, decidedAt: now() });
    },

    async callTool(bridgeId, toolName, args = {}, ctx = {}) {
      const bridge = await getBridgeOrThrow(bridgeId);
      if (!bridge.enabled) return { status: "denied", reason: "bridge_disabled" };
      const perms = await store.listToolPermissions(bridgeId);
      const perm = perms.find((p) => p.toolName === toolName);
      if (!perm) return { status: "denied", reason: "tool_unknown" };
      if (!perm.enabled) return { status: "denied", reason: "tool_disabled" };
      const policyResult = await policy.evaluate({
        toolName, riskClass: perm.riskClass, toolEnabled: true, args,
        approval: ctx.approval || null,
        spentMicros: ctx.spentMicros || 0, estimateMicros: ctx.estimateMicros || 0,
        dailyCapMicros: ctx.dailyCapMicros ?? null,
      });
      await appendAudit(store, {
        actor: ctx.actor || "agent", action: "tool.policy", bridgeId,
        detail: { toolName, decision: policyResult.decision, reason: policyResult.reason, riskClass: perm.riskClass },
      }, { now });
      if (policyResult.decision === "deny") return { status: "denied", reason: policyResult.reason };
      if (policyResult.decision === "needs_approval") {
        return { status: "needs_approval", reason: policyResult.reason, payloadHash: policyResult.payloadHash, riskClass: perm.riskClass };
      }
      await assertEgress(bridge);
      const secret = await bridgeSecret(bridge);
      const transport = transportFactory(bridge, { credential: secret });
      const result = await transport.callTool(toolName, args);
      if (transport.close) { try { await transport.close(); } catch { /* ignore */ } }
      const rawText = (result.content || []).map((c) => (c && c.type === "text" ? c.text : "")).join("");
      const truncated = rawText.length > MAX_TOOL_OUTPUT_CHARS;
      const capped = truncated ? rawText.slice(0, MAX_TOOL_OUTPUT_CHARS) : rawText;
      const text = redactSecrets(capped, [secret, ...(ctx.secrets || [])]);
      await appendAudit(store, { actor: ctx.actor || "agent", action: "tool.called", bridgeId, detail: { toolName, truncated, outputChars: rawText.length } }, { now, secrets: [secret] });
      return { status: "ok", text, truncated, rawLength: rawText.length, isError: !!result.isError };
    },

    async testConnection(bridgeId) {
      const bridge = await getBridgeOrThrow(bridgeId);
      try {
        const discovery = await gateway.discover(bridgeId);
        return {
          ok: true, bridgeId, protocolVersion: discovery.protocolVersion,
          toolCount: discovery.tools.length, resourceCount: discovery.resources.length,
          promptCount: discovery.prompts.length, serverInfo: discovery.serverInfo,
        };
      } catch (e) {
        const message = String((e && e.message) || e);
        try {
          const cur = await getBridgeOrThrow(bridgeId);
          await store.putBridge({ ...cur, status: "error", lastTestAt: now(), lastError: message, updatedAt: now() });
        } catch { /* keep original error */ }
        await appendAudit(store, { actor: "user", action: "bridge.test_failed", bridgeId, detail: { error: message } }, { now });
        return { ok: false, bridgeId, error: message };
      }
    },
  };
  return gateway;
}
