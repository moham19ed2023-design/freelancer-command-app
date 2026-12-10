// Cloudflare Worker runtime (Phase 4): the SAME workflow engine and
// task service as local Phase 1–3, bound to D1 + Queues + Cron in the
// user's own account. Single-tenant per deployment: every route except
// /health requires the installation bearer token (only its SHA-256
// hash is stored, in env.INSTALL_TOKEN_HASH).
import { InMemoryStore } from "../../core/store-memory.js";
import { createVault } from "../../core/vault.js";
import { createTaskService, appendAudit } from "../../core/tasks.js";
import { createPolicy } from "../../core/policy.js";
import { createMcpGateway } from "../../core/mcp-gateway.js";
import { createWorkflowEngine } from "../../core/engine.js";
import { validateWorkflow, IntegrityError } from "../../core/workflows.js";
import { stableStringify } from "../../core/util.js";
import { D1Store } from "./d1-store.js";
import { secureCompare } from "../../core/nodes-builtin.js";
import { createAgentRegistry, createAgentRuntime, createSupervisor } from "../../core/agents.js";
import { createOpenAiCompatibleProvider, createProviderRegistry } from "../../core/providers.js";
import { createSdkTransportFactory } from "../../core/mcp-transport-sdk.js";
import {
  discoverProtectedResource, discoverAuthorizationServer, generatePkce,
  buildAuthorizationRequest, registerDynamicClient, exchangeAuthorizationCode,
  createOAuthTokenRefresher, OAUTH_TOKEN_OWNER_KIND, OAUTH_PENDING_KIND,
} from "../../core/mcp-oauth.js";
import { fetchGuarded } from "../../core/ssrf.js";
import { createNodeRegistry } from "../../core/nodes-registry.js";
import { createPluginRegistry, samplePluginPackages, PluginError } from "../../core/plugins.js";
import { createEventBus, createTriggerService, TriggerError } from "../../core/triggers.js";
import { createCredentialGateway, CredentialError } from "../../core/credentials.js";

export const WORKER_VERSION = "phase4-cloudflare-v1";

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function hmacSha256Hex(secret, message) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(String(secret)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(String(message)));
  return [...new Uint8Array(sig)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function workerPollTransportFactory() {
  return (trigger) => ({
    async poll({ cursor, parameters }) {
      const url = parameters.url;
      if (!url) throw new Error("poll url is required (feedId transports are app-side only)");
      const res = await fetchGuarded(url, { resolver: dnsResolvePublic, fetchFn: (u, o) => fetch(u, o), headers: { accept: "application/json" } });
      if (!res.ok) throw new Error("poll_http_" + res.status);
      const data = res && typeof res.json === "function" ? await res.json().catch(() => null) : null;
      const items = Array.isArray(data) ? data : (data && Array.isArray(data.items) ? data.items : []);
      const nextCursor = data && data.cursor != null ? data.cursor : cursor;
      return { items, cursor: nextCursor };
    },
  });
}

export function createWebCryptoAdapter(masterKeyB64) {
  let keyPromise = null;
  async function key() {
    if (!keyPromise) {
      keyPromise = crypto.subtle.importKey("raw", b64ToBytes(masterKeyB64), "AES-GCM", false, ["encrypt", "decrypt"]);
    }
    return keyPromise;
  }
  return {
    async encrypt(plaintext, _keyVersion = 1) {
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, await key(), new TextEncoder().encode(String(plaintext)));
      return {
        nonceB64: btoa(String.fromCharCode(...nonce)),
        ciphertextB64: btoa(String.fromCharCode(...new Uint8Array(ct))),
      };
    },
    async decrypt({ nonceB64, ciphertextB64 }, _keyVersion = 1) {
      const pt = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: b64ToBytes(nonceB64) }, await key(), b64ToBytes(ciphertextB64));
      return new TextDecoder().decode(pt);
    },
  };
}

async function dnsResolvePublic(hostname) {
  const out = [];
  for (const type of ["A", "AAAA"]) {
    try {
      const r = await fetch("https://cloudflare-dns.com/dns-query?name=" + encodeURIComponent(hostname) + "&type=" + type, { headers: { accept: "application/dns-json" } });
      if (!r.ok) continue;
      const d = await r.json();
      for (const a of (d.Answer || [])) if (a.type === 1 || a.type === 28) out.push({ address: a.data, ttl: a.TTL });
    } catch { /* treat as no answer; caller fails closed */ }
  }
  return out;
}
function oauthGuardedFetch(url, init = {}) {
  return fetchGuarded(url, {
    resolver: dnsResolvePublic,
    fetchFn: (u, o) => fetch(u, o),
    headers: init.headers || {},
    method: init.method || "GET",
    body: init.body,
  });
}
function randomB64Url(bytes = 32) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let s = "";
  for (const b of buf) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function createCore(env = {}) {
  const store = env.DB ? new D1Store(env.DB) : (env.MEMORY_STORE || new InMemoryStore());
  const vault = env.MASTER_KEY_B64 ? createVault({ store, cryptoAdapter: createWebCryptoAdapter(env.MASTER_KEY_B64) }) : null;
  const policy = createPolicy({ hashFn: sha256Hex });
  const tasks = createTaskService({ store });
  const providers = createProviderRegistry();
  providers.register("openai-compatible", createOpenAiCompatibleProvider({
    fetchFn: (u, o) => fetch(u, o),
  }));
  const agentRegistry = createAgentRegistry({ store });
  // Test-only escape hatch (loopback SDK servers in Node tests). Never
  // set in a real deployment: production stays https+public-DNS only.
  const allowPrivate = env.ALLOW_PRIVATE_HOSTS_FOR_TEST === "1";
  const credentials = vault ? createCredentialGateway({ store, vault, policy, sha256HexFn: sha256Hex }) : null;
  const gateway = createMcpGateway({
    store, vault, credentialGateway: credentials, policy,
    transportFactory: createSdkTransportFactory({ fetchFn: (u, o) => fetch(u, o) }),
    resolver: dnsResolvePublic,
    allowPrivateHostsForTest: allowPrivate,
    tokenRefresher: vault ? createOAuthTokenRefresher({ vault, store, fetchFn: oauthGuardedFetch }) : null,
  });
  const nodeRegistry = createNodeRegistry();
  const plugins = createPluginRegistry({
    store, nodeRegistry, policy, vault, credentialGateway: credentials, mcpGateway: gateway,
    sha256HexFn: sha256Hex, fetchFn: (u, o) => fetch(u, o), resolver: dnsResolvePublic,
    allowPrivateHostsForTest: allowPrivate,
  });
  let engineRef = null;
  const workflowServiceProxy = { createWorkflow: (args) => engineRef.workflows.createWorkflow(args) };
  const agentRuntime = createAgentRuntime({ store, registry: agentRegistry, policy, vault, credentialGateway: credentials, providers, workflowService: workflowServiceProxy, mcpGateway: gateway, pluginRegistry: plugins });
  const agentSupervisor = createSupervisor({ runtime: agentRuntime, registry: agentRegistry, store });
  const eventBus = createEventBus({ store, taskService: tasks, hashFn: sha256Hex });
  let triggersRef = null;
  const engine = createWorkflowEngine({
    store, taskService: tasks, hashFn: sha256Hex, agentRuntime, agentSupervisor, mcpGateway: gateway,
    nodeRegistry, pluginRegistry: plugins,
    onExecutionFinished: (info) => (triggersRef ? triggersRef.handleExecutionFinished(info) : null),
  });
  engineRef = engine;
  const triggers = createTriggerService({
    store, vault, credentialGateway: credentials, policy, eventBus, taskService: tasks,
    engine: { createExecution: (args) => engine.createExecution(args) },
    fullEngine: { runExecution: (id) => engine.runExecution(id) },
    nodeRegistry, pollTransportFactory: workerPollTransportFactory(),
    hmacSha256Hex, sha256HexFn: sha256Hex,
    resolver: dnsResolvePublic, allowPrivateHostsForTest: allowPrivate,
  });
  triggersRef = triggers;
  eventBus.setRouter((event) => triggers.routeEvent(event));
  return { store, vault, policy, tasks, engine, gateway, plugins, eventBus, triggers, credentials, agentRegistry, agentRuntime, agentSupervisor, providers };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
}
async function authorized(request, env) {
  if (!env.INSTALL_TOKEN_HASH) return false; // fail closed
  const header = request.headers.get("authorization") || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return false;
  return secureCompare(await sha256Hex(token), String(env.INSTALL_TOKEN_HASH).toLowerCase());
}
async function readBody(request) {
  try { return await request.json(); } catch { return {}; }
}
function errorResponse(e) {
  if (e && e.name === "PluginError") return json({ error: e.code || "plugin_error", message: e.message, errors: e.errors || undefined }, 400);
  if (e && e.name === "TriggerError") return json({ error: e.code || "trigger_error", message: e.message }, 400);
  if (e && e.name === "CredentialError") return json({ error: e.code || "credential_error", message: e.message }, 400);
  if (e && e.name === "SsrfError") return json({ error: "ssrf_blocked", message: e.message }, 400);
  if (e && e.name === "NotFoundError") return json({ error: "not_found", message: e.message }, 404);
  if (e && e.name === "ValidationError") return json({ error: "validation_failed", errors: e.errors || [] }, 400);
  if (e && e.name === "IntegrityError") return json({ error: "integrity_error", message: e.message }, 400);
  return json({ error: "internal", message: String((e && e.message) || e) }, 500);
}

async function runExecutionMessage(core, env, executionId) {
  const auth = await core.engine.claimExecution(executionId, { workerId: "cf-queue", leaseSeconds: 30 });
  if (!auth) return null;
  const current = await core.engine.runClaimed(auth, { maxSteps: 100 });
  if (current.status === "running" && env.TASK_QUEUE) {
    await env.TASK_QUEUE.send({ executionId: current.id });
  }
  return current;
}

async function handleSyncImport(core, body) {
  const entries = Array.isArray(body.workflows) ? body.workflows : [];
  let importedWorkflows = 0, importedVersions = 0, skippedWorkflows = 0, skippedVersions = 0;
  for (const entry of entries) {
    const wf = entry.workflow;
    const versions = entry.versions || [];
    if (!wf || !wf.id) continue;
    for (const v of versions) {
      const res = validateWorkflow(v.graph);
      if (!res.ok) return json({ error: "validation_failed", errors: res.errors, versionId: v.id }, 400);
      if ((await sha256Hex(stableStringify(v.graph))) !== v.hash) {
        return json({ error: "integrity_error", versionId: v.id }, 400);
      }
    }
    const existing = await core.store.getWorkflow(wf.id);
    if (!existing) {
      await core.store.putWorkflow(wf);
      importedWorkflows++;
    } else {
      skippedWorkflows++;
      if (wf.headVersionId) await core.store.putWorkflow({ ...existing, headVersionId: wf.headVersionId, updatedAt: wf.updatedAt || existing.updatedAt });
    }
    for (const v of versions) {
      const present = await core.store.getWorkflowVersion(wf.id, v.id);
      if (present) { skippedVersions++; continue; }
      await core.store.putWorkflowVersion({ ...v, workflowId: wf.id });
      importedVersions++;
    }
  }
  return json({ imported: { workflows: importedWorkflows, versions: importedVersions }, skipped: { workflows: skippedWorkflows, versions: skippedVersions } });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const seg = url.pathname.split("/").filter(Boolean);
    if (seg.length === 1 && seg[0] === "health") {
      return json({ ok: true, adapter: "cloudflare", version: WORKER_VERSION });
    }
    // OAuth callback is reached by a browser redirect (no install
    // token); its protection is the unguessable state + PKCE verifier
    // vaulted at /start time. Every other route requires the token.
    const isOAuthCallback = seg[0] === "bridges" && seg[2] === "oauth" && seg[3] === "callback" && request.method === "GET";
    const isWebhookIngress = seg[0] === "triggers" && seg[1] === "webhook" && seg[2] && request.method === "POST";
    if (isWebhookIngress) {
      const core = createCore(env);
      try {
        const rawBody = await request.text();
        const headers = {};
        request.headers.forEach((v, k) => { headers[String(k).toLowerCase()] = v; });
        const res = await core.triggers.handleWebhook({ slug: seg[2], rawBody, headers });
        return json(res.body, res.status);
      } catch (e) { return errorResponse(e); }
    }
    if (!isOAuthCallback && !(await authorized(request, env))) return json({ error: "unauthorized" }, 401);
    const core = createCore(env);
    try {
      if (request.method === "POST" && seg[0] === "workflows" && seg.length === 1) {
        const body = await readBody(request);
        const res = await core.engine.createWorkflow({ graph: body.graph, author: "user" });
        return json(res, 201);
      }
      if (request.method === "GET" && seg[0] === "workflows" && seg.length === 1) {
        return json({ workflows: await core.store.listWorkflows() });
      }
      if (seg[0] === "workflows" && seg[1]) {
        const workflowId = seg[1];
        if (request.method === "GET" && seg.length === 2) {
          const head = await core.engine.workflows.getHeadVersion(workflowId);
          return json(head);
        }
        if (request.method === "POST" && seg[2] === "versions") {
          const body = await readBody(request);
          return json(await core.engine.saveNewVersion(workflowId, body.graph, { author: "user", label: body.label || null }), 201);
        }
        if (request.method === "GET" && seg[2] === "versions") {
          return json({ versions: await core.engine.listVersions(workflowId) });
        }
        if (request.method === "POST" && seg[2] === "restore") {
          const body = await readBody(request);
          return json(await core.engine.restoreVersion(workflowId, body.versionId, { author: "user" }));
        }
        if (request.method === "POST" && seg[2] === "executions") {
          const body = await readBody(request);
          const exec = await core.engine.createExecution({
            workflowId, owner: "cloud",
            triggerInput: body.triggerInput || {},
            triggerType: body.triggerType || "api",
          });
          if (env.TASK_QUEUE) await env.TASK_QUEUE.send({ executionId: exec.id });
          return json(exec, 202);
        }
        if (request.method === "GET" && seg[2] === "executions") {
          return json({ executions: await core.store.listExecutions({ workflowId, limit: 100 }) });
        }
      }
      if (seg[0] === "executions" && seg[1]) {
        const executionId = seg[1];
        if (request.method === "GET" && seg.length === 2) {
          return json(await core.engine.getExecution(executionId));
        }
        if (request.method === "POST" && seg[2] === "cancel") {
          return json(await core.engine.cancelExecution(executionId));
        }
        if (request.method === "POST" && seg[2] === "resume") {
          const resumed = await core.engine.resumeExecution(executionId);
          if (resumed.status === "queued" && env.TASK_QUEUE) await env.TASK_QUEUE.send({ executionId: resumed.id });
          return json(resumed);
        }
      }
      if (request.method === "POST" && seg[0] === "approvals" && seg[1] && seg[2] === "decide") {
        const body = await readBody(request);
        return json(await core.engine.decideApproval(seg[1], body.decision === "rejected" ? "rejected" : "approved"));
      }
      if (request.method === "POST" && seg[0] === "tasks" && seg.length === 1) {
        const body = await readBody(request);
        const res = await core.tasks.enqueue({
          userId: "local", type: body.type || "ping", payload: body.payload || {},
          idempotencyKey: body.idempotencyKey, scheduledAt: body.scheduledAt || null,
          maxAttempts: body.maxAttempts || 3,
        });
        return json(res, res.created ? 201 : 200);
      }
      if (request.method === "GET" && seg[0] === "tasks" && seg[1]) {
        const task = await core.store.getTask(seg[1]);
        if (!task) return json({ error: "not_found" }, 404);
        return json(task);
      }
      if (seg[0] === "bridges" && seg[1] && seg[2] === "oauth") {
        const bridgeId = seg[1];
        const bridge = await core.store.getBridge(bridgeId);
        if (!bridge) return json({ error: "not_found" }, 404);
        if (!core.vault) return json({ error: "vault_not_configured" }, 500);
        if (seg[3] === "start" && request.method === "POST") {
          const body = await readBody(request);
          const discovery = await discoverProtectedResource(bridge.url, { fetchFn: oauthGuardedFetch });
          if (!discovery.authorizationServers.length) return json({ error: "oauth_discovery_failed" }, 400);
          const meta = await discoverAuthorizationServer(discovery.authorizationServers[0], { fetchFn: oauthGuardedFetch });
          const redirectUri = url.origin + "/bridges/" + bridgeId + "/oauth/callback";
          let clientId = body.clientId || bridge.oauthClientId || null;
          let clientSecret = body.clientSecret || null;
          if (!clientId) {
            if (!meta.registration_endpoint) return json({ error: "manual_client_required" }, 400);
            const reg = await registerDynamicClient({ metadata: meta, redirectUris: [redirectUri], fetchFn: oauthGuardedFetch });
            clientId = reg.clientId;
            clientSecret = reg.clientSecret;
          }
          const pkce = await generatePkce();
          const state = randomB64Url(16);
          await core.vault.put(OAUTH_PENDING_KIND, bridgeId, "pending", JSON.stringify({
            verifier: pkce.codeVerifier, state, clientId, clientSecret,
            resource: discovery.resource, issuer: meta.issuer || discovery.authorizationServers[0], redirectUri,
          }));
          const authorizeUrl = buildAuthorizationRequest({
            metadata: meta, resource: discovery.resource, clientId, redirectUri,
            scopes: discovery.scopesSupported || meta.scopes_supported || [],
            state, codeChallenge: pkce.codeChallenge,
          });
          return json({ authorizeUrl, state, clientId });
        }
        if (seg[3] === "callback" && request.method === "GET") {
          const code = url.searchParams.get("code");
          const state = url.searchParams.get("state");
          if (!code || !state) return json({ error: "callback_params_missing" }, 400);
          const pendings = await core.vault.listMasked(OAUTH_PENDING_KIND, bridgeId);
          const latest = pendings[pendings.length - 1];
          if (!latest) return json({ error: "no_pending_oauth" }, 400);
          const pending = JSON.parse(await core.vault.getPlaintext(latest.id, OAUTH_PENDING_KIND, bridgeId));
          if (pending.state !== state) return json({ error: "state_mismatch" }, 400);
          const meta = await discoverAuthorizationServer(pending.issuer, { fetchFn: oauthGuardedFetch });
          const tokens = await exchangeAuthorizationCode({
            metadata: meta, clientId: pending.clientId, clientSecret: pending.clientSecret,
            code, codeVerifier: pending.verifier, redirectUri: pending.redirectUri,
            resource: pending.resource, fetchFn: oauthGuardedFetch,
          });
          const cred = await core.vault.put(OAUTH_TOKEN_OWNER_KIND, bridgeId, "oauth tokens", JSON.stringify({
            accessToken: tokens.access_token,
            refreshToken: tokens.refresh_token || null,
            expiresAt: tokens.expires_in ? new Date(Date.now() + tokens.expires_in * 1000).toISOString() : null,
            clientId: pending.clientId, clientSecret: pending.clientSecret,
            resource: pending.resource, issuer: pending.issuer, scope: tokens.scope || null,
          }));
          await core.vault.remove(latest.id, OAUTH_PENDING_KIND, bridgeId);
          await core.store.putBridge({ ...bridge, authKind: "oauth", credentialId: cred.id, status: "discovered" });
          return json({ ok: true, bridgeId });
        }
      }
      if (seg[0] === "plugins") {
        if (request.method === "GET" && seg.length === 1) {
          return json({ plugins: await core.plugins.listInstalled(), repos: await core.plugins.listRepos() });
        }
        if (request.method === "GET" && seg[1] === "catalog") {
          const q = String(url.searchParams.get("q") || "").toLowerCase();
          const category = String(url.searchParams.get("category") || "").toLowerCase();
          const entries = [];
          for (const pkg of await samplePluginPackages(sha256Hex)) {
            const m = pkg.manifest;
            entries.push({
              id: m.id, name: m.name, publisher: m.publisher, version: m.version,
              kind: m.kind || "declarative", description: m.description || "", category: m.category || "general",
              permissions: m.permissions || [], dependencies: m.dependencies || [], compatibility: m.compatibility || {},
              signatureStatus: "integrity_only", manifest: m, signature: pkg.signature, source: "bundled",
              installed: !!(await core.store.getPluginInstall(m.id)),
            });
          }
          for (const repo of await core.plugins.listRepos()) {
            try {
              for (const e of await core.plugins.fetchRepoCatalog(repo.id)) entries.push({ ...e, source: "repo:" + repo.name });
            } catch (e) { entries.push({ source: "repo:" + repo.name, error: String((e && e.message) || e) }); }
          }
          const filtered = entries.filter((e) => e.id && (!q || (e.id + " " + e.name + " " + e.description).toLowerCase().includes(q)) && (!category || String(e.category).toLowerCase() === category));
          return json({ plugins: filtered });
        }
        if (request.method === "POST" && seg[1] === "install" && seg.length === 2) {
          const body = await readBody(request);
          const pkg = body.manifest ? body : { manifest: body };
          return json(await core.plugins.install(pkg, { grantedPermissions: body.grantedPermissions || null }), 201);
        }
        if (seg[1] === "repos") {
          if (request.method === "GET" && seg.length === 2) return json({ repos: await core.plugins.listRepos() });
          if (request.method === "POST" && seg.length === 2) {
            const body = await readBody(request);
            return json(await core.plugins.addRepo(body), 201);
          }
          if (request.method === "DELETE" && seg[2]) return json(await core.plugins.removeRepo(seg[2]));
          if (request.method === "GET" && seg[2] && seg[3] === "catalog") return json({ plugins: await core.plugins.fetchRepoCatalog(seg[2]) });
        }
        if (seg[1] && seg[1] !== "catalog" && seg[1] !== "install" && seg[1] !== "repos") {
          const pluginId = seg[1];
          if (request.method === "GET" && seg.length === 2) {
            const rec = await core.plugins.getInstall(pluginId);
            if (!rec) return json({ error: "not_found" }, 404);
            return json(rec);
          }
          if (request.method === "DELETE" && seg.length === 2) return json(await core.plugins.uninstall(pluginId));
          if (request.method === "POST" && seg[2] === "enable") return json(await core.plugins.setEnabled(pluginId, true));
          if (request.method === "POST" && seg[2] === "disable") return json(await core.plugins.setEnabled(pluginId, false));
          if (request.method === "POST" && seg[2] === "update") {
            const body = await readBody(request);
            return json(await core.plugins.update(pluginId, body.manifest ? body : { manifest: body }));
          }
        }
      }
      if (seg[0] === "triggers") {
        if (request.method === "GET" && seg.length === 1) {
          return json({ triggers: await core.triggers.listTriggers({ userId: "local" }), types: core.triggers.listTriggerTypes() });
        }
        if (request.method === "POST" && seg.length === 1) {
          const body = await readBody(request);
          return json(await core.triggers.createTrigger({ ...body, userId: "local" }), 201);
        }
        if (request.method === "POST" && seg[1] === "tick") {
          const ticked = await core.triggers.tick();
          const processed = await core.triggers.processDueTasks({ run: true });
          return json({ ...ticked, processed });
        }
        if (seg[1] && seg[1] !== "tick" && seg[1] !== "webhook") {
          const triggerId = seg[1];
          if (request.method === "GET" && seg.length === 2) {
            const rec = await core.triggers.getTrigger(triggerId, { userId: "local" });
            if (!rec) return json({ error: "not_found" }, 404);
            return json(rec);
          }
          if (request.method === "PUT" && seg.length === 2) {
            const body = await readBody(request);
            return json(await core.triggers.updateTrigger(triggerId, { ...body, userId: "local" }));
          }
          if (request.method === "DELETE" && seg.length === 2) {
            return json(await core.triggers.deleteTrigger(triggerId, { userId: "local" }));
          }
          if (request.method === "POST" && seg[2] === "enable") return json(await core.triggers.setEnabled(triggerId, true, { userId: "local" }));
          if (request.method === "POST" && seg[2] === "disable") return json(await core.triggers.setEnabled(triggerId, false, { userId: "local" }));
          if (request.method === "POST" && seg[2] === "fire") {
            const body = await readBody(request);
            return json(await core.triggers.fireTrigger(triggerId, { userId: "local", payload: body.payload || {} }));
          }
          if (request.method === "POST" && seg[2] === "poll") {
            return json(await core.triggers.runPoll(triggerId, { userId: "local", force: true }));
          }
        }
      }
      if (seg[0] === "events") {
        if (request.method === "GET" && seg.length === 1) {
          const type = url.searchParams.get("type") || undefined;
          return json({ events: await core.eventBus.listHistory({ userId: "local", type }) });
        }
        if (request.method === "POST" && seg[1] === "publish") {
          const body = await readBody(request);
          return json(await core.eventBus.publish({ ...body, userId: "local" }), 201);
        }
        if (request.method === "POST" && seg[1] && seg[2] === "retry") {
          return json(await core.eventBus.retryFailed(seg[1]));
        }
        if (request.method === "POST" && seg[1] === "process") {
          return json(await core.triggers.processDueTasks({ run: true }));
        }
      }
      if (request.method === "POST" && seg[0] === "trigger-approvals" && seg[1] && seg[2] === "decide") {
        const body = await readBody(request);
        return json(await core.triggers.decideTriggerApproval(seg[1], body.decision === "rejected" ? "rejected" : "approved", { userId: "local", run: true }));
      }
      if (seg[0] === "credentials") {
        if (!core.credentials) return json({ error: "vault_not_configured" }, 500);
        if (request.method === "GET" && seg.length === 1) {
          return json({ credentials: await core.credentials.listCredentials({ ownerKind: url.searchParams.get("ownerKind") || undefined, ownerId: url.searchParams.get("ownerId") || undefined }) });
        }
        if (request.method === "POST" && seg.length === 1) {
          const body = await readBody(request);
          return json(await core.credentials.createCredential(body), 201);
        }
        if (seg[1]) {
          const credentialId = seg[1];
          if (request.method === "GET" && seg.length === 2) return json(await core.credentials.getCredential(credentialId));
          if (request.method === "DELETE" && seg.length === 2) return json(await core.credentials.deleteCredential(credentialId));
          if (request.method === "POST" && seg[2] === "rotate") {
            const body = await readBody(request);
            return json(await core.credentials.rotateCredential(credentialId, { newPlaintext: body.plaintext || null, expiresAt: body.expiresAt || null }));
          }
          if (request.method === "POST" && seg[2] === "revoke") return json(await core.credentials.revokeCredential(credentialId));
          if (request.method === "POST" && seg[2] === "update") {
            const body = await readBody(request);
            return json(await core.credentials.updateCredential(credentialId, body));
          }
          if (request.method === "GET" && seg[2] === "history") {
            return json({ history: await core.credentials.usageHistory(credentialId) });
          }
        }
      }
      if (request.method === "POST" && seg[0] === "sync" && seg[1] === "import") {
        return handleSyncImport(core, await readBody(request));
      }
      if (request.method === "GET" && seg[0] === "sync" && seg[1] === "export") {
        const workflows = await core.store.listWorkflows();
        const versionsByWorkflow = {};
        for (const wf of workflows) versionsByWorkflow[wf.id] = await core.store.listWorkflowVersions(wf.id);
        const executions = await core.store.listExecutions({ limit: 500 });
        return json({ workflows, versionsByWorkflow, executions });
      }
      return json({ error: "not_found" }, 404);
    } catch (e) {
      return errorResponse(e);
    }
  },

  async queue(batch, env) {
    const core = createCore(env);
    for (const msg of batch.messages || []) {
      try {
        const body = msg.body || {};
        if (body.executionId) {
          await runExecutionMessage(core, env, body.executionId);
        } else if (body.triggerDispatch) {
          await core.triggers.processDueTasks({ run: true });
        } else {
          const claim = await core.tasks.claimNext({ workerId: "cf-queue", leaseSeconds: 30 });
          if (claim) {
            if (claim.task.type === "ping") {
              await core.tasks.complete(claim.task.id, claim.claimedVersion, { pong: true });
            } else {
              await core.tasks.fail(claim.task.id, claim.claimedVersion, new Error("unknown task type: " + claim.task.type));
            }
          }
        }
      } catch (e) {
        // Per-message failure must not poison the batch; the task lease
        // expiry + redelivery is the recovery path.
        try { await appendAudit(core.store, { actor: "system", action: "queue.message_failed", detail: { error: String((e && e.message) || e) } }); } catch { /* ignore */ }
      }
      if (msg && typeof msg.ack === "function") { try { msg.ack(); } catch { /* ignore */ } }
    }
  },

  async scheduled(_event, env) {
    const core = createCore(env);
    // Discovery TTL refresh (Phase 7): keep bridge tool caches fresh
    // without refetching on every cron tick.
    try {
      for (const bridge of await core.store.listBridges()) {
        if (bridge.enabled) await core.gateway.refreshDiscoveryIfStale(bridge.id, { maxAgeMs: 15 * 60 * 1000 });
      }
    } catch (e) {
      try { await appendAudit(core.store, { actor: "system", action: "discovery.refresh_failed", detail: { error: String((e && e.message) || e) } }); } catch { /* ignore */ }
    }
    try {
      await core.triggers.tick();
      await core.triggers.processDueTasks({ run: false });
    } catch (e) {
      try { await appendAudit(core.store, { actor: "system", action: "trigger.tick_failed", detail: { error: String((e && e.message) || e) } }); } catch { /* ignore */ }
    }
    const made = await core.tasks.materializeSchedules();
    for (const task of made) {
      try {
        if (task.type === "workflow.execute" && task.payload && task.payload.workflowId) {
          const exec = await core.engine.createExecution({
            workflowId: task.payload.workflowId, owner: "cloud",
            triggerInput: task.payload.triggerInput || {}, triggerType: "schedule",
          });
          if (env.TASK_QUEUE) await env.TASK_QUEUE.send({ executionId: exec.id });
          const claim = await core.tasks.claimTask(task.id, { workerId: "cf-cron", leaseSeconds: 30 });
          if (claim) await core.tasks.complete(task.id, claim.claimedVersion, { dispatched: exec.id });
        } else if (env.TASK_QUEUE) {
          await env.TASK_QUEUE.send({ taskId: task.id });
        }
      } catch (e) {
        try { await appendAudit(core.store, { actor: "system", action: "schedule.dispatch_failed", taskId: task.id, detail: { error: String((e && e.message) || e) } }); } catch { /* ignore */ }
      }
    }
  },
};
