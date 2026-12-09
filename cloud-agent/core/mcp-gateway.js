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

export function createMcpGateway({ store, vault = null, policy, transportFactory, resolver, now = () => new Date().toISOString() }) {
  if (typeof transportFactory !== "function") throw new Error("gateway requires a transportFactory");
  async function getBridgeOrThrow(bridgeId) {
    const b = await store.getBridge(bridgeId);
    if (!b) throw new NotFoundError("bridge not found: " + bridgeId);
    return b;
  }
  async function bridgeSecret(bridge) {
    if (!bridge.credentialId || !vault) return null;
    try { return await vault.getPlaintext(bridge.credentialId, "mcp", bridge.id); }
    catch { return null; }
  }

  return {
    async registerBridge({ name, url, trustTier = "L0_unverified", authKind = "none", credentialId = null }) {
      const parsed = validateBridgeUrl(url);
      const bridge = {
        id: newId("bridge"), name: String(name || parsed.hostname), url: parsed.toString(),
        trustTier, authKind, credentialId: credentialId || null,
        enabled: true, status: "pending_test", createdAt: now(), updatedAt: now(),
      };
      await store.putBridge(bridge);
      await appendAudit(store, { actor: "user", action: "bridge.registered", bridgeId: bridge.id, detail: { name: bridge.name, trustTier } }, { now });
      return bridge;
    },

    async discover(bridgeId) {
      const bridge = await getBridgeOrThrow(bridgeId);
      await assertHostPublic(new URL(bridge.url).hostname, resolver);
      const secret = await bridgeSecret(bridge);
      const transport = transportFactory(bridge, { credential: secret });
      const init = await transport.initialize();
      const [tools, resources, prompts] = await Promise.all([
        transport.listTools(), transport.listResources(), transport.listPrompts(),
      ]);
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
      await store.putBridge({ ...bridge, status: "discovered", updatedAt: now() });
      await appendAudit(store, { actor: "system", action: "bridge.discovered", bridgeId, detail: { toolCount: tools.length, resourceCount: resources.length, protocolVersion: init.protocolVersion } }, { now });
      return discovery;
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
      await assertHostPublic(new URL(bridge.url).hostname, resolver);
      const secret = await bridgeSecret(bridge);
      const transport = transportFactory(bridge, { credential: secret });
      const result = await transport.callTool(toolName, args);
      const rawText = (result.content || []).map((c) => (c && c.type === "text" ? c.text : "")).join("");
      const truncated = rawText.length > MAX_TOOL_OUTPUT_CHARS;
      const capped = truncated ? rawText.slice(0, MAX_TOOL_OUTPUT_CHARS) : rawText;
      const text = redactSecrets(capped, [secret, ...(ctx.secrets || [])]);
      await appendAudit(store, { actor: ctx.actor || "agent", action: "tool.called", bridgeId, detail: { toolName, truncated, outputChars: rawText.length } }, { now, secrets: [secret] });
      return { status: "ok", text, truncated, rawLength: rawText.length, isError: !!result.isError };
    },
  };
}
