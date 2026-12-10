// Plugin & Extension System core (Phase 7). Declarative plugins only
// in this phase: a plugin contributes workflow nodes, agent tools and
// optional MCP bridge definitions as DATA (manifest), never as code
// executed in-process. Node contributions are registered into the ONE
// existing Node Registry (nodes-registry.js) under namespaced types,
// so the Workflow Engine, Visual Builder catalog and agent runtime
// all see them through the same contracts. Code plugins are a
// designed-for future (kind:"code" manifests validate but refuse to
// install until a tested sandbox exists).
import { NotFoundError } from "./contracts.js";
import { clone, newId, stableStringify } from "./util.js";
import { redactSecrets } from "./redact.js";
import { appendAudit } from "./tasks.js";
import { evaluateExpression, evalTemplate } from "./expressions.js";
import { fetchGuarded, validateBridgeUrl } from "./ssrf.js";

export const PLATFORM_VERSION = "1.0.0";
export const PLUGIN_KINDS = ["declarative", "code"];
export const PLUGIN_PERMISSIONS = [
  "nodes.execute", "http.request", "mcp.call", "agents.use", "secrets.plugin",
];
// Permissions a plugin can never obtain from the manifest layer:
// finance/file/credential access stays with first-party hosts only.
const PLUGIN_FORBIDDEN_PERMISSION_PREFIXES = ["finance.", "files.", "credentials.", "vault.", "store."];

export class PluginError extends Error {
  constructor(code, message) { super(message); this.name = "PluginError"; this.code = code; }
}

/* ---------------- semver (small, exact subset we ship) ---------------- */
export function parsePluginSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v || "").trim());
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] || "" };
}
export function comparePluginSemver(a, b) {
  const pa = typeof a === "string" ? parsePluginSemver(a) : a;
  const pb = typeof b === "string" ? parsePluginSemver(b) : b;
  if (!pa || !pb) return 0;
  for (const k of ["major", "minor", "patch"]) {
    if (pa[k] !== pb[k]) return pa[k] < pb[k] ? -1 : 1;
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre < pb.pre ? -1 : pa.pre > pb.pre ? 1 : 0;
}
export function satisfiesPluginRange(version, range) {
  const v = parsePluginSemver(version);
  if (!v) return false;
  const r = String(range || "*").trim();
  if (!r || r === "*") return true;
  for (const term of r.split(/\s+/).filter(Boolean)) {
    if (!satisfiesPluginRangeTerm(v, version, term)) return false;
  }
  return true;
}
function satisfiesPluginRangeTerm(v, versionStr, term) {
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?)$/.exec(term);
  if (!m) return false;
  const op = m[1] || "=";
  let want = m[2];
  const parts = want.split(".");
  while (parts.length < 3) parts.push("0");
  want = parts.join(".");
  const cmp = comparePluginSemver(versionStr, want);
  if (op === "=") return cmp === 0;
  if (op === ">=") return cmp >= 0;
  if (op === "<=") return cmp <= 0;
  if (op === ">") return cmp > 0;
  if (op === "<") return cmp < 0;
  if (op === "^") {
    const w = parsePluginSemver(want);
    return cmp >= 0 && v.major === w.major && (w.major > 0 || v.minor === w.minor);
  }
  if (op === "~") {
    const w = parsePluginSemver(want);
    return cmp >= 0 && v.major === w.major && v.minor === w.minor;
  }
  return false;
}

/* ---------------- manifest validation ---------------- */
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{2,120}$/;
const NODE_TYPE_RE = /^[a-z0-9][a-z0-9._-]*$/;
const PARAM_TYPES = new Set(["string", "number", "integer", "boolean", "enum", "object", "array"]);
const HANDLER_KINDS = new Set(["set", "http", "mcpTool"]);

function pluginManifestErrors(manifest) {
  const errors = [];
  const err = (code, message, path) => errors.push({ code, message, path });
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return [{ code: "invalid_manifest", message: "manifest must be an object", path: "$" }];
  }
  if (!manifest.id || !PLUGIN_ID_RE.test(String(manifest.id))) err("invalid_id", "manifest.id must be a slug (a-z 0-9 . _ -)", "$.id");
  if (!manifest.name || !String(manifest.name).trim()) err("missing_field", "manifest.name is required", "$.name");
  if (!parsePluginSemver(manifest.version)) err("invalid_version", "manifest.version must be semver x.y.z", "$.version");
  if (!manifest.publisher || !String(manifest.publisher).trim()) err("missing_field", "manifest.publisher is required", "$.publisher");
  const kind = manifest.kind || "declarative";
  if (!PLUGIN_KINDS.includes(kind)) err("invalid_kind", "manifest.kind must be declarative|code", "$.kind");
  const compat = manifest.compatibility || {};
  const platformRange = compat.platform || compat.platformRange || null;
  if (platformRange && !/^[0-9<>=^~*. \-]+$/.test(String(platformRange))) {
    err("invalid_compatibility", "compatibility.platform is not a supported range", "$.compatibility.platform");
  }
  for (const perm of manifest.permissions || []) {
    const p = String(perm);
    if (PLUGIN_FORBIDDEN_PERMISSION_PREFIXES.some((pre) => p.startsWith(pre))) {
      err("forbidden_permission", "permission '" + p + "' can never be granted to a plugin", "$.permissions");
    } else if (!PLUGIN_PERMISSIONS.includes(p)) {
      err("unknown_permission", "unknown permission '" + p + "'", "$.permissions");
    }
  }
  for (const dep of manifest.dependencies || []) {
    if (!dep || !PLUGIN_ID_RE.test(String(dep.id || ""))) err("invalid_dependency", "dependency id must be a plugin slug", "$.dependencies");
    else if (dep.range && !parsePluginSemver(String(dep.range).replace(/^[<>=^~* ]+/, ""))) err("invalid_dependency", "dependency range for " + dep.id + " is not a valid range", "$.dependencies");
  }
  const nodes = (manifest.contributions && manifest.contributions.nodes) || [];
  const seenTypes = new Set();
  for (const n of nodes) {
    if (!n || !n.type || !NODE_TYPE_RE.test(String(n.type))) { err("invalid_node", "node contribution needs a valid type", "$.contributions.nodes"); continue; }
    if (!String(n.type).startsWith(String(manifest.id) + ".")) {
      err("node_namespace", "node type '" + n.type + "' must be namespaced under plugin id '" + manifest.id + ".'", "$.contributions.nodes");
    }
    if (seenTypes.has(n.type)) err("duplicate_node", "duplicate node type " + n.type, "$.contributions.nodes");
    seenTypes.add(n.type);
    validateDeclarativeSpec(n.handler, "$.contributions.nodes[" + n.type + "]", err);
    validateParamSchema(n.parameters, "$.contributions.nodes[" + n.type + "].parameters", err);
    if (n.riskClass && !["read", "draft", "sensitive"].includes(n.riskClass)) err("invalid_risk", "node riskClass must be read|draft|sensitive", "$.contributions.nodes");
  }
  for (const t of (manifest.contributions && manifest.contributions.agentTools) || []) {
    if (!t || !t.name || !NODE_TYPE_RE.test(String(t.name))) { err("invalid_agent_tool", "agent tool contribution needs a valid name", "$.contributions.agentTools"); continue; }
    if (!String(t.name).startsWith(String(manifest.id) + ".")) err("agent_tool_namespace", "agent tool '" + t.name + "' must be namespaced under plugin id", "$.contributions.agentTools");
    validateDeclarativeSpec(t.handler, "$.contributions.agentTools[" + t.name + "]", err);
  }
  for (const b of (manifest.contributions && manifest.contributions.mcpBridges) || []) {
    if (!b || !b.url) { err("invalid_mcp_bridge", "mcp bridge contribution needs a url", "$.contributions.mcpBridges"); continue; }
    try { validateBridgeUrl(b.url); } catch { err("invalid_mcp_bridge", "mcp bridge url must be a public https URL: " + b.url, "$.contributions.mcpBridges"); }
  }
  if (kind === "declarative" && !nodes.length && !((manifest.contributions || {}).agentTools || []).length && !((manifest.contributions || {}).mcpBridges || []).length) {
    err("empty_contributions", "declarative plugin declares no nodes, agent tools or bridges", "$.contributions");
  }
  return errors;
}
function validateDeclarativeSpec(spec, path, err) {
  if (!spec || typeof spec !== "object") { err("invalid_handler", "handler spec object is required", path); return; }
  if (!HANDLER_KINDS.has(spec.kind)) { err("invalid_handler", "handler kind must be set|http|mcpTool (arbitrary code is never accepted)", path + ".kind"); return; }
  if (spec.kind === "http") {
    if (!spec.urlExpression) err("invalid_handler", "http handler needs urlExpression", path);
    if (spec.method && !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(String(spec.method).toUpperCase())) err("invalid_handler", "http method not allowed", path);
    if (spec.headers && (typeof spec.headers !== "object" || Array.isArray(spec.headers))) err("invalid_handler", "http headers must be an object of literal values", path);
  }
  if (spec.kind === "mcpTool" && !spec.bridgeIdExpression) err("invalid_handler", "mcpTool handler needs bridgeIdExpression", path);
  if (spec.kind === "set" && (!spec.assignments || typeof spec.assignments !== "object")) err("invalid_handler", "set handler needs assignments object", path);
}
function validateParamSchema(params, path, err) {
  if (params == null) return;
  if (typeof params !== "object" || Array.isArray(params)) { err("invalid_parameters", "parameters must be a schema object", path); return; }
  for (const [field, def] of Object.entries(params)) {
    if (!def || typeof def !== "object" || !PARAM_TYPES.has(def.type)) {
      err("invalid_parameters", "parameter '" + field + "' needs a valid type", path + "." + field);
    }
  }
}
export function validatePluginManifest(manifest) {
  const errors = pluginManifestErrors(manifest);
  return { ok: errors.length === 0, errors };
}

/* ---------------- signature / integrity ---------------- */
export function canonicalPluginManifest(manifest) {
  const copy = { ...(manifest || {}) };
  delete copy.signature;
  return stableStringify(copy);
}
export async function computePluginDigest(manifest, sha256HexFn) {
  if (typeof sha256HexFn !== "function") throw new Error("plugin digest requires a sha256HexFn adapter");
  return sha256HexFn(canonicalPluginManifest(manifest));
}
export async function verifyPluginPackage(pkg, { sha256HexFn, verifyFn = null, trustRoots = [] } = {}) {
  const manifest = (pkg && pkg.manifest) || null;
  if (!manifest) return { ok: false, status: "invalid_package", reason: "package.manifest is required" };
  const signature = (pkg && (pkg.signature || manifest.signature)) || null;
  const signer = (pkg && pkg.signer) || manifest.signer || null;
  if (trustRoots.length && signer && !trustRoots.includes(signer)) {
    return { ok: false, status: "untrusted_signer", reason: "signer '" + signer + "' is not in trust roots", signer };
  }
  if (!signature) return { ok: true, status: "unsigned", reason: "no signature supplied", signer };
  if (verifyFn) {
    const ok = await verifyFn({ manifest, canonical: canonicalPluginManifest(manifest), signature, signer });
    return ok
      ? { ok: true, status: "verified", signer }
      : { ok: false, status: "signature_invalid", reason: "signature verification failed", signer };
  }
  // Default: integrity digest (tamper-evidence), NOT publisher identity.
  // Callers that need authenticity inject verifyFn + trustRoots.
  const expected = await computePluginDigest(manifest, sha256HexFn);
  return signature === expected
    ? { ok: true, status: "integrity_only", signer }
    : { ok: false, status: "signature_invalid", reason: "manifest digest mismatch (integrity check)", signer };
}

/* ---------------- declarative execution ---------------- */
function requiredPermissionForKind(kind) {
  if (kind === "http") return "http.request";
  if (kind === "mcpTool") return "mcp.call";
  return "nodes.execute";
}
function checkSchemaRequired(schema, obj, label, errors) {
  if (!schema || !Array.isArray(schema.required)) return;
  for (const key of schema.required) {
    if (!obj || obj[key] === undefined) errors.push(label + " missing required field '" + key + "'");
  }
}

export function createPluginRegistry(deps = {}) {
  const {
    store, nodeRegistry = null, policy = null, vault = null, mcpGateway = null,
    sha256HexFn = null, verifyFn = null, trustRoots = [], requireSignature = false,
    fetchFn = null, resolver = null, allowPrivateHostsForTest = false,
    platformVersion = PLATFORM_VERSION, now = () => new Date().toISOString(),
  } = deps;
  if (!store) throw new Error("plugin registry requires a store");
  if (!nodeRegistry || typeof nodeRegistry.register !== "function") {
    throw new Error("plugin registry requires the shared nodeRegistry (single source of node types)");
  }
  const localNodes = new Map(); // pluginId -> [nodeTypes]

  async function audit(action, detail, actor = "user") {
    try { await appendAudit(store, { actor, action, detail }, { now }); } catch { /* audit best-effort on plugin paths */ }
  }
  async function getInstallOrThrow(id) {
    const rec = await store.getPluginInstall(id);
    if (!rec) throw new NotFoundError("plugin not installed: " + id);
    return rec;
  }
  function checkCompatibility(manifest) {
    const range = (manifest.compatibility || {}).platform || (manifest.compatibility || {}).platformRange || null;
    if (!range) return;
    if (!satisfiesPluginRange(platformVersion, String(range))) {
      throw new PluginError("incompatible_platform", "plugin requires platform " + range + " but host is " + platformVersion);
    }
  }
  async function checkDependencies(manifest, exceptId = null) {
    const missing = [];
    for (const dep of manifest.dependencies || []) {
      if (dep.id === exceptId) continue;
      const installed = await store.getPluginInstall(dep.id);
      if (!installed || !satisfiesPluginRange(installed.version, dep.range || "*")) {
        missing.push({ id: dep.id, range: dep.range || "*", installed: installed ? installed.version : null });
      }
    }
    if (missing.length) {
      const e = new PluginError("dependency_missing", "unmet plugin dependencies: " + missing.map((m) => m.id + "@" + m.range).join(", "));
      e.missing = missing;
      throw e;
    }
  }

  async function runDeclarative(spec, ctx, install) {
    const perm = requiredPermissionForKind(spec.kind);
    const granted = install.grantedPermissions || (install.manifest && install.manifest.permissions) || [];
    if (!granted.includes(perm) && perm !== "nodes.execute") {
      const e = new Error("plugin permission denied: " + perm); e.code = "plugin_permission_denied"; throw e;
    }
    const { item, node, vars } = ctx;
    const evaluate = ctx.evaluate || ((expr) => evaluateExpression(expr, { json: item.json || {}, vars: vars || {}, item }));
    const evalTpl = ctx.evalTemplate || ((s) => evalTemplate(String(s), { json: item.json || {}, vars: vars || {}, item }));
    // A handler field may name a node parameter (e.g. "urlExpression",
    // whose value is itself an expression) or be an expression directly.
    // Literal agent-tool arguments fall back to themselves when they are
    // not valid expressions.
    function resolveField(fieldValue) {
      if (fieldValue == null) return undefined;
      const params = node.parameters || {};
      if (typeof fieldValue === "string" && Object.prototype.hasOwnProperty.call(params, fieldValue)) {
        return resolveValue(params[fieldValue]);
      }
      return resolveValue(fieldValue);
    }
    function resolveValue(v) {
      if (typeof v !== "string") return v;
      try { return evaluate(v); } catch { return v; }
    }
    if (spec.kind === "set") {
      const assignments = (spec.assignments && Object.keys(spec.assignments).length)
        ? spec.assignments
        : (((node.parameters || {}).assignments) || {});
      for (const [key, expr] of Object.entries(assignments)) {
        const value = typeof expr === "string" ? resolveValue(expr) : clone(expr);
        item.json[key] = value;
        if (vars) vars[key] = value;
      }
      return { item, port: "main" };
    }
    if (spec.kind === "mcpTool") {
      if (!mcpGateway) throw new Error("mcp gateway unavailable");
      const bridgeId = resolveField(spec.bridgeIdExpression || "bridgeIdExpression");
      const toolName = resolveField(spec.toolNameExpression || "toolNameExpression");
      const args = spec.argsExpression ? resolveField(spec.argsExpression) : ((node.parameters || {}).args || {});
      const res = await mcpGateway.callTool(bridgeId, toolName, args || {}, { actor: "plugin:" + install.id, approval: ctx.approval || null });
      if (res.status === "needs_approval") { const e = new Error("mcp tool needs approval"); e.code = "mcp_needs_approval"; throw e; }
      if (res.status !== "ok") { const e = new Error("mcp tool denied: " + res.reason); e.code = "mcp_denied"; throw e; }
      item.json = { ...item.json, mcpResult: { bridgeId, toolName, text: res.text } };
      return { item, port: "main" };
    }
    if (spec.kind === "http") {
      const method = String(spec.method || "GET").toUpperCase();
      const url = String(resolveField(spec.urlExpression));
      const bodyVal = spec.bodyExpression ? resolveField(spec.bodyExpression) : undefined;
      let secret = null;
      if (spec.secretRef && credentialGateway) {
        try { secret = await credentialGateway.useCredential(spec.secretRef, { ownerKind: "plugin", ownerId: install.id, callerId: "plugin:" + install.id, callerKind: "plugin" }); } catch { secret = null; }
      } else if (spec.secretRef && vault) {
        try { secret = await vault.getPlaintext(spec.secretRef, "plugin", install.id); } catch { secret = null; }
      }
      const headers = { ...(spec.headers || {}) };
      if (secret) headers.authorization = "Bearer " + secret;
      let res;
      const doFetch = fetchFn || ((u, o) => fetch(u, o));
      if (resolver && !allowPrivateHostsForTest) {
        res = await fetchGuarded(url, { resolver, fetchFn: doFetch, method, headers, body: bodyVal !== undefined ? JSON.stringify(bodyVal) : undefined });
      } else {
        if (!allowPrivateHostsForTest) validateBridgeUrl(url);
        res = await doFetch(url, { method, headers, body: bodyVal !== undefined ? JSON.stringify(bodyVal) : undefined });
      }
      const raw = res && typeof res.text === "function" ? await res.text() : "";
      let data;
      try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
      const capped = typeof data === "string" && data.length > 20000 ? data.slice(0, 20000) : data;
      const redacted = redactSecrets(typeof capped === "string" ? capped : JSON.stringify(capped ?? ""), [secret]);
      let parsed = capped;
      if (typeof capped !== "string") parsed = capped;
      else { try { parsed = JSON.parse(redacted); } catch { parsed = redacted; } }
      item.json = { ...item.json, http: { status: res.status, ok: !!(res.ok ?? (res.status >= 200 && res.status < 300)), data: parsed } };
      return { item, port: res.status >= 200 && res.status < 300 ? "main" : "error" };
    }
    throw new Error("unsupported declarative handler kind: " + spec.kind);
  }

  function nodeProviderFor(install, nodeDef) {
    return {
      description: nodeDef.description || "",
      riskClass: nodeDef.riskClass || "draft",
      external: true,
      ports: nodeDef.ports || ["main", "error"],
      parameters: nodeDef.parameters || {},
      pluginId: install.id,
      pluginInputSchema: nodeDef.inputSchema || null,
      pluginOutputSchema: nodeDef.outputSchema || null,
      handler: async (ctx) => {
        const fresh = await store.getPluginInstall(install.id);
        if (!fresh || !fresh.enabled) { const e = new Error("plugin disabled: " + install.id); e.code = "plugin_disabled"; throw e; }
        const inputErrors = [];
        checkSchemaRequired(nodeDef.inputSchema, { ...(ctx.item.json || {}), ...(ctx.vars || {}) }, "plugin input", inputErrors);
        if (inputErrors.length) { const e = new Error(inputErrors.join("; ")); e.code = "plugin_input_invalid"; throw e; }
        if (policy && nodeDef.riskClass === "sensitive") {
          const decision = await policy.evaluate({ toolName: nodeDef.type, riskClass: "sensitive", args: ctx.node.parameters || {} });
          if (decision.decision !== "allow") {
            const e = new Error("plugin node needs approval (" + decision.reason + ")");
            e.code = "plugin_needs_approval"; e.payloadHash = decision.payloadHash; throw e;
          }
        }
        const out = await runDeclarative(nodeDef.handler, ctx, fresh);
        const outputErrors = [];
        checkSchemaRequired(nodeDef.outputSchema, out.item.json || {}, "plugin output", outputErrors);
        if (outputErrors.length) { const e = new Error(outputErrors.join("; ")); e.code = "plugin_output_invalid"; throw e; }
        await audit("plugin.node_executed", { pluginId: install.id, nodeType: nodeDef.type }, "workflow");
        return out;
      },
    };
  }

  function registerInstallNodes(install) {
    const types = [];
    for (const nodeDef of (install.manifest.contributions || {}).nodes || []) {
      if (nodeRegistry.has(nodeDef.type)) {
        const existing = nodeRegistry.get(nodeDef.type);
        if (!existing || existing.pluginId !== install.id) {
          throw new PluginError("node_type_conflict", "node type already registered: " + nodeDef.type);
        }
      }
      nodeRegistry.register(nodeDef.type, nodeProviderFor(install, nodeDef));
      types.push(nodeDef.type);
    }
    localNodes.set(install.id, types);
    return types;
  }
  function unregisterInstallNodes(install) {
    const types = localNodes.get(install.id) || ((install.manifest.contributions || {}).nodes || []).map((n) => n.type);
    for (const t of types) {
      const p = nodeRegistry.get(t);
      if (p && p.pluginId === install.id && typeof nodeRegistry.unregister === "function") nodeRegistry.unregister(t);
    }
    if (typeof nodeRegistry.unregister !== "function") {
      // Legacy registries without unregister: mark disabled via handler flag.
      for (const t of types) { const p = nodeRegistry.get(t); if (p) p.pluginId = null; }
    }
    localNodes.delete(install.id);
  }

  async function registerBridges(install) {
    const ids = [];
    if (!mcpGateway) return ids;
    const granted = install.grantedPermissions || [];
    if (!granted.includes("mcp.call")) return ids;
    for (const b of (install.manifest.contributions || {}).mcpBridges || []) {
      const bridge = await mcpGateway.registerBridge({ name: (install.manifest.name || install.id) + ": " + (b.name || b.url), url: b.url, authKind: b.authKind || "none", trustTier: "L0_unverified" });
      ids.push(bridge.id);
    }
    return ids;
  }
  async function unregisterBridges(install) {
    if (!mcpGateway) return;
    for (const id of install.bridgeIds || []) {
      try { await mcpGateway.deleteBridge(id); } catch { /* already gone */ }
    }
  }

  const registry = {
    validateManifest: validatePluginManifest,
    async inspectPackage(pkg) {
      const manifest = (pkg && pkg.manifest) || null;
      const validation = validatePluginManifest(manifest);
      const sig = await verifyPluginPackage(pkg, { sha256HexFn, verifyFn, trustRoots });
      let compatibility = null;
      try { checkCompatibility(manifest || {}); compatibility = { ok: true }; }
      catch (e) { compatibility = { ok: false, reason: e.message }; }
      return {
        manifest, validation, signature: sig, compatibility,
        kind: manifest ? (manifest.kind || "declarative") : null,
        nodes: manifest ? ((manifest.contributions || {}).nodes || []).map((n) => n.type) : [],
        permissions: manifest ? (manifest.permissions || []) : [],
        dependencies: manifest ? (manifest.dependencies || []) : [],
      };
    },

    async install(pkg, { actor = "user", enabled = true, grantedPermissions = null, requireSignature: reqSig = null } = {}) {
      const manifest = (pkg && pkg.manifest) || null;
      const validation = validatePluginManifest(manifest);
      if (!validation.ok) {
        const e = new PluginError("invalid_manifest", "manifest validation failed: " + validation.errors.map((x) => x.message).join("; "));
        e.errors = validation.errors; throw e;
      }
      if ((manifest.kind || "declarative") === "code") {
        const e = new PluginError("code_plugins_deferred", "code plugins are not executable in this phase (no sandbox); declarative plugins only");
        await audit("plugin.install_failed", { pluginId: manifest.id, reason: e.code }, actor);
        throw e;
      }
      const sig = await verifyPluginPackage(pkg, { sha256HexFn, verifyFn, trustRoots });
      const mustSign = reqSig != null ? reqSig : requireSignature;
      if (!sig.ok || (mustSign && sig.status === "unsigned")) {
        const e = new PluginError("signature_failed", "plugin signature check failed: " + (sig.reason || sig.status));
        e.signature = sig;
        await audit("plugin.install_failed", { pluginId: manifest.id, reason: "signature_failed", signatureStatus: sig.status }, actor);
        throw e;
      }
      try {
        checkCompatibility(manifest);
        await checkDependencies(manifest);
      } catch (e) {
        await audit("plugin.install_failed", { pluginId: manifest.id, reason: e.code }, actor);
        throw e;
      }
      const existing = await store.getPluginInstall(manifest.id);
      if (existing) throw new PluginError("already_installed", "plugin already installed (use update): " + manifest.id);
      const granted = grantedPermissions ? [...grantedPermissions] : [...(manifest.permissions || [])];
      for (const p of granted) {
        if (PLUGIN_FORBIDDEN_PERMISSION_PREFIXES.some((pre) => String(p).startsWith(pre)) || !PLUGIN_PERMISSIONS.includes(p)) {
          throw new PluginError("forbidden_permission", "cannot grant permission: " + p);
        }
      }
      const install = {
        id: manifest.id, manifest: clone(manifest), version: manifest.version,
        enabled: !!enabled, grantedPermissions: granted,
        signatureStatus: sig.status, signer: sig.signer || null,
        status: "installed", bridgeIds: [],
        installedAt: now(), updatedAt: now(), history: [{ action: "installed", version: manifest.version, at: now() }],
      };
      let registeredTypes = [];
      try {
        registeredTypes = enabled ? registerInstallNodes(install) : [];
        install.bridgeIds = enabled ? await registerBridges(install) : [];
      } catch (e) {
        unregisterInstallNodes(install);
        await audit("plugin.install_failed", { pluginId: manifest.id, reason: e.code || String(e.message) }, actor);
        throw e;
      }
      install.nodeTypes = registeredTypes;
      const saved = await store.putPluginInstall(install);
      await audit("plugin.installed", { pluginId: manifest.id, version: manifest.version, signatureStatus: sig.status, nodes: registeredTypes }, actor);
      return saved;
    },

    async update(id, pkg, { actor = "user" } = {}) {
      const current = await getInstallOrThrow(id);
      const manifest = (pkg && pkg.manifest) || null;
      const validation = validatePluginManifest(manifest);
      if (!validation.ok) {
        const e = new PluginError("invalid_manifest", "manifest validation failed"); e.errors = validation.errors; throw e;
      }
      if (manifest.id !== id) throw new PluginError("plugin_id_mismatch", "update manifest id must match installed plugin");
      if (comparePluginSemver(manifest.version, current.version) <= 0) {
        throw new PluginError("version_not_newer", "update version must be greater than installed " + current.version);
      }
      if ((manifest.kind || "declarative") === "code") throw new PluginError("code_plugins_deferred", "code plugins deferred");
      const sig = await verifyPluginPackage(pkg, { sha256HexFn, verifyFn, trustRoots });
      if (!sig.ok || (requireSignature && sig.status === "unsigned")) {
        throw new PluginError("signature_failed", "plugin signature check failed");
      }
      checkCompatibility(manifest);
      await checkDependencies(manifest, id);
      const next = {
        ...current, manifest: clone(manifest), version: manifest.version,
        signatureStatus: sig.status, signer: sig.signer || null, updatedAt: now(),
        history: [...(current.history || []), { action: "updated", from: current.version, to: manifest.version, at: now() }],
      };
      unregisterInstallNodes(current);
      try {
        next.nodeTypes = current.enabled ? registerInstallNodes(next) : [];
        next.bridgeIds = current.bridgeIds || [];
      } catch (e) {
        // Rollback: restore previous registration and record untouched.
        try { registerInstallNodes(current); } catch { /* node conflict persists */ }
        await audit("plugin.update_failed", { pluginId: id, reason: e.code || String(e.message) }, actor);
        throw e;
      }
      const saved = await store.putPluginInstall(next);
      await audit("plugin.updated", { pluginId: id, from: current.version, to: manifest.version }, actor);
      return saved;
    },

    async setEnabled(id, enabled, { actor = "user" } = {}) {
      const current = await getInstallOrThrow(id);
      if (enabled && !current.enabled) {
        const types = registerInstallNodes(current);
        const bridges = await registerBridges(current);
        const saved = await store.putPluginInstall({ ...current, enabled: true, nodeTypes: types, bridgeIds: [...(current.bridgeIds || []), ...bridges], updatedAt: now() });
        await audit("plugin.enabled", { pluginId: id }, actor);
        return saved;
      }
      if (!enabled && current.enabled) {
        unregisterInstallNodes(current);
        const saved = await store.putPluginInstall({ ...current, enabled: false, nodeTypes: [], updatedAt: now() });
        await audit("plugin.disabled", { pluginId: id }, actor);
        return saved;
      }
      return current;
    },

    async uninstall(id, { actor = "user" } = {}) {
      const current = await getInstallOrThrow(id);
      unregisterInstallNodes(current);
      await unregisterBridges(current);
      await store.deletePluginInstall(id); // cascades plugin credentials
      await audit("plugin.uninstalled", { pluginId: id, version: current.version }, actor);
      return { ok: true, pluginId: id };
    },

    async getInstall(id) { return store.getPluginInstall(id); },
    async listInstalled() { return store.listPluginInstalls(); },

    // Re-register enabled installs' nodes into the shared registry
    // (after a restart the registry is empty but installs persist).
    async rehydrate() {
      const installs = await store.listPluginInstalls();
      const done = [];
      for (const install of installs) {
        if (!install.enabled) continue;
        if ((localNodes.get(install.id) || []).length) { done.push(install.id); continue; }
        try { registerInstallNodes(install); done.push(install.id); }
        catch (e) { await audit("plugin.rehydrate_failed", { pluginId: install.id, reason: String((e && e.message) || e) }, "system"); }
      }
      return done;
    },

    /* ----- repos (external catalogs; fetched as data, never code) ----- */
    async addRepo({ id = null, name, url, trustTier = "L0_unverified" } = {}) {
      if (!name || !url) throw new PluginError("invalid_repo", "repo needs name and url");
      if (!allowPrivateHostsForTest) validateBridgeUrl(url);
      const repo = {
        id: id || newId("repo"), name: String(name), url: String(url), trustTier,
        createdAt: now(), updatedAt: now(),
      };
      const saved = await store.putPluginRepo(repo);
      await audit("plugin.repo_added", { repoId: repo.id, name: repo.name }, "user");
      return saved;
    },
    async listRepos() { return store.listPluginRepos(); },
    async removeRepo(id) {
      const repo = await store.getPluginRepo(id);
      if (!repo) throw new NotFoundError("plugin repo not found: " + id);
      await store.deletePluginRepo(id);
      await audit("plugin.repo_removed", { repoId: id }, "user");
      return { ok: true, repoId: id };
    },
    async fetchRepoCatalog(repoId) {
      const repo = await store.getPluginRepo(repoId);
      if (!repo) throw new NotFoundError("plugin repo not found: " + repoId);
      const doFetch = fetchFn || ((u, o) => fetch(u, o));
      let res;
      if (resolver && !allowPrivateHostsForTest) {
        res = await fetchGuarded(repo.url, { resolver, fetchFn: doFetch });
      } else {
        if (!allowPrivateHostsForTest) validateBridgeUrl(repo.url);
        res = await doFetch(repo.url, {});
      }
      const data = res && typeof res.json === "function" ? await res.json() : JSON.parse(await res.text());
      const entries = Array.isArray(data) ? data : (data.plugins || []);
      const out = [];
      for (const entry of entries) {
        const pkg = entry && entry.manifest ? entry : { manifest: entry, signature: entry && entry.signature };
        const manifest = pkg.manifest;
        if (!manifest || !manifest.id) continue;
        const sig = await verifyPluginPackage(pkg, { sha256HexFn, verifyFn, trustRoots });
        out.push({
          id: manifest.id, name: manifest.name, publisher: manifest.publisher,
          version: manifest.version, kind: manifest.kind || "declarative",
          description: manifest.description || "", category: manifest.category || "general",
          permissions: manifest.permissions || [], dependencies: manifest.dependencies || [],
          compatibility: manifest.compatibility || {}, signatureStatus: sig.status,
          manifest, signature: pkg.signature || null, repoId,
          installed: !!(await store.getPluginInstall(manifest.id)),
        });
      }
      return out;
    },

    /* ----- agent integration ----- */
    async toolsForAgent(agent) {
      const installs = await store.listPluginInstalls();
      const tools = [];
      for (const install of installs) {
        if (!install.enabled) continue;
        const granted = install.grantedPermissions || [];
        if (!granted.includes("agents.use") && !granted.includes("nodes.execute")) continue;
        for (const t of pluginAgentToolDefs(install)) {
          if ((agent.toolAllowlist || []).some((e) => e === t.name || e === install.id + ".*" || e === install.id + ":" + t.name)) {
            tools.push({ name: t.name, description: t.description || "", parameters: t.parameters || { type: "object", properties: {}, required: [] }, riskClass: t.riskClass || "draft", pluginId: install.id });
          }
        }
      }
      return tools;
    },
    async riskClassFor(name) {
      const installs = await store.listPluginInstalls();
      for (const install of installs) {
        for (const t of pluginAgentToolDefs(install)) if (t.name === name) return t.riskClass || "draft";
        for (const n of (install.manifest.contributions || {}).nodes || []) if (n.type === name) return n.riskClass || "draft";
      }
      return null;
    },
    async executeAgentTool(name, args = {}, ctx = {}) {
      const installs = await store.listPluginInstalls();
      for (const install of installs) {
        for (const t of pluginAgentToolDefs(install)) {
          if (t.name !== name) continue;
          if (!install.enabled) { const e = new Error("plugin disabled: " + install.id); e.code = "plugin_disabled"; throw e; }
          const granted = install.grantedPermissions || [];
          if (!granted.includes("agents.use") && !granted.includes("nodes.execute")) {
            const e = new Error("plugin permission denied: agents.use"); e.code = "plugin_permission_denied"; throw e;
          }
          const riskClass = t.riskClass || "draft";
          if (policy) {
            const decision = await policy.evaluate({ toolName: name, riskClass, args, approval: ctx.approval || null });
            if (decision.decision === "needs_approval") { const e = new Error("plugin tool needs approval"); e.code = "plugin_needs_approval"; e.payloadHash = decision.payloadHash; throw e; }
            if (decision.decision === "deny") { const e = new Error("plugin tool denied: " + decision.reason); e.code = "plugin_denied"; throw e; }
          }
          const item = { json: clone(args || {}) };
          const node = { parameters: clone(args || {}) };
          const scope = { json: item.json, vars: item.json, item };
          const out = await runDeclarative(t.handler, {
            item, node, vars: item.json, approval: ctx.approval || null,
            evaluate: (expr) => evaluateExpression(expr, scope),
            evalTemplate: (s) => evalTemplate(String(s), scope),
          }, install);
          await audit("plugin.agent_tool_executed", { pluginId: install.id, toolName: name }, ctx.actor || "agent");
          return out.item.json.mcpResult ? out.item.json.mcpResult.text : out.item.json;
        }
      }
      return null; // not a plugin tool: caller falls through
    },
  };
  return registry;
}

function pluginAgentToolDefs(install) {
  return ((install.manifest.contributions || {}).agentTools || []).map((t) => ({
    ...t, parameters: t.parameters || agentParamsFromNodeSchema(t.parameters),
  }));
}
function agentParamsFromNodeSchema(params) {
  const properties = {};
  const required = [];
  for (const [field, def] of Object.entries(params || {})) {
    properties[field] = { type: def.type === "integer" ? "integer" : def.type };
    if (def.required) required.push(field);
  }
  return { type: "object", properties, required };
}

/* Bundled sample packages: real declarative plugins (local repo seed),
   signed with the integrity digest scheme so install works out of the
   box. They are samples, clearly labeled — not marketplace filler. */
export function samplePluginManifests() {
  return [
    {
      id: "com.freelancerledger.sample-transform",
      name: "Sample Transform", publisher: "Freelancer Ledger (bundled sample)",
      version: "1.0.0", kind: "declarative", category: "transform",
      description: "Declarative field-mapping node: copies/renames workflow item fields with expressions. No network, no code.",
      compatibility: { platform: ">=1.0.0 <2.0.0" },
      permissions: ["nodes.execute"],
      contributions: {
        nodes: [{
          type: "com.freelancerledger.sample-transform.map_fields",
          description: "Copy fields from the current item into new keys using expressions.",
          riskClass: "draft", ports: ["main", "error"],
          parameters: { assignments: { type: "object", required: true, description: "field -> expression map" } },
          inputSchema: { type: "object", properties: {} },
          outputSchema: { type: "object", properties: {} },
          handler: { kind: "set", assignments: {} },
        }],
      },
    },
    {
      id: "com.freelancerledger.sample-http",
      name: "Sample HTTP GET", publisher: "Freelancer Ledger (bundled sample)",
      version: "1.0.0", kind: "declarative", category: "http",
      description: "Declarative HTTP GET node through the SSRF-guarded fetch. URL from an expression; response capped and redacted.",
      compatibility: { platform: ">=1.0.0 <2.0.0" },
      permissions: ["nodes.execute", "http.request"],
      contributions: {
        nodes: [{
          type: "com.freelancerledger.sample-http.fetch",
          description: "GET a public https URL (SSRF-guarded) and attach {status, ok, data}.",
          riskClass: "draft", ports: ["main", "error"],
          parameters: { urlExpression: { type: "string", required: true, description: "Expression evaluating to a public https URL" } },
          handler: { kind: "http", method: "GET", urlExpression: "urlExpression" },
        }],
      },
    },
  ];
}
export async function samplePluginPackages(sha256HexFn) {
  const out = [];
  for (const manifest of samplePluginManifests()) {
    out.push({ manifest, signature: await computePluginDigest(manifest, sha256HexFn) });
  }
  return out;
}
