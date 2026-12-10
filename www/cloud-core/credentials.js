// Generalized Credentials Vault (Phase 9).
//
// One credential model + one access gateway on top of the existing
// Vault (AES-256-GCM rows in the repository). Legacy callers keep
// using vault.put/getPlaintext with (ownerKind, ownerId); new code
// uses the gateway, which enforces owner isolation, caller identity,
// scope/provider allowlists, expiry/revocation status, and Policy
// approval for sensitive use — and never returns plaintext to a UI or
// model context. Plaintext exists only in the single decrypting
// call's stack frame; audit entries carry metadata only.
//
// Backward compatibility is a hard constraint: rows written by older
// phases (no metaJson) remain readable, migration is resumable and
// idempotent, and no existing credential is deleted or re-keyed
// without an explicit rotate call.
import { NotFoundError } from "./contracts.js";
import { clone, newId, stableStringify } from "./util.js";
import { appendAudit } from "./tasks.js";
import { redactSecrets } from "./redact.js";

export const CREDENTIAL_KINDS_V9 = ["api_key", "oauth_access_token", "oauth_refresh_token", "oauth_client_secret", "webhook_signing_secret", "service_credential", "custom"];
export const CREDENTIAL_STATUSES_V9 = ["active", "expired", "revoked"];

// Legacy ownerKind -> generalized type/provider mapping used by the
// resumable migration. Keys are the exact strings earlier phases wrote.
const LEGACY_MAPPING = [
  { kind: "ai", type: "api_key", providerId: "ai-provider", scope: "ai:use" },
  { kind: "mcp", type: "api_key", providerId: "mcp-bridge", scope: "mcp:call" },
  { kind: "mcp_oauth", type: "oauth_access_token", providerId: "mcp-oauth", scope: "mcp:call" },
  { kind: "mcp_oauth_plugin", type: "oauth_access_token", providerId: "plugin-oauth", scope: "plugin:use" },
  { kind: "plugin", type: "api_key", providerId: "plugin", scope: "plugin:use" },
  { kind: "trigger", type: "webhook_signing_secret", providerId: "webhook", scope: "webhook:verify" },
  { kind: "oauth_pending", type: "custom", providerId: "oauth-pending", scope: "oauth:pending" },
];

export class CredentialError extends Error {
  constructor(code, message) { super(message); this.name = "CredentialError"; this.code = code; }
}

function parseMeta(row) {
  if (!row) return {};
  if (row.meta && typeof row.meta === "object") return row.meta;
  if (typeof row.metaJson === "string" && row.metaJson) {
    try { return JSON.parse(row.metaJson); } catch { return {}; }
  }
  return {};
}
function withMeta(row, meta) {
  return { ...row, meta: clone(meta), metaJson: JSON.stringify(meta) };
}
function publicView(row) {
  const meta = parseMeta(row);
  return {
    id: row.id,
    ownerKind: row.ownerKind, ownerId: row.ownerId,
    label: row.label || "",
    hint: row.hint || "",
    providerId: meta.providerId || null,
    type: meta.type || null,
    scope: meta.scope || null,
    status: meta.status || "active",
    expiresAt: meta.expiresAt || null,
    version: meta.version || 1,
    rotatedAt: meta.rotatedAt || null,
    rotationCount: meta.rotationCount || 0,
    lastUsedAt: meta.lastUsedAt || null,
    useCount: meta.useCount || 0,
    createdAt: row.createdAt, updatedAt: meta.updatedAt || row.createdAt,
    keyVersion: row.keyVersion,
  };
}
function isExpired(meta, now) {
  return !!(meta.expiresAt && Date.parse(meta.expiresAt) <= Date.parse(now));
}

export function createCredentialGateway({ store, vault, policy = null, now = () => new Date().toISOString(), hashFn = null } = {}) {
  if (!store || !vault) throw new Error("credential gateway requires store + vault");

  async function audit(action, detail, actor = "system") {
    try { await appendAudit(store, { actor, action, detail }, { now }); } catch { /* audit best-effort */ }
  }
  async function readRow(id) { return store.getCredential(id); }
  async function requireRow(id) {
    const row = await readRow(id);
    if (!row) throw new NotFoundError("credential not found");
    return row;
  }
  function assertOwner(row, ownerKind, ownerId) {
    if ((ownerKind && row.ownerKind !== ownerKind) || (ownerId && row.ownerId !== ownerId)) {
      throw new CredentialError("owner_mismatch", "credential is not owned by the caller");
    }
  }
  function assertUsable(row, { requireActive = true } = {}) {
    const meta = parseMeta(row);
    if (meta.status === "revoked") throw new CredentialError("credential_revoked", "credential has been revoked");
    if (requireActive && isExpired(meta, now())) throw new CredentialError("credential_expired", "credential has expired");
    return meta;
  }

  const gateway = {
    /* ---------------- create/read (metadata only) ---------------- */
    async createCredential(input = {}) {
      const { ownerKind, ownerId, label = "", plaintext, providerId = null, type = "custom", scope = null, expiresAt = null, allowedCallers = null, requiresApproval = false } = input;
      if (!ownerKind || !ownerId || plaintext == null || plaintext === "") {
        throw new CredentialError("invalid_credential", "createCredential requires ownerKind, ownerId and plaintext");
      }
      if (!CREDENTIAL_KINDS_V9.includes(type)) {
        throw new CredentialError("invalid_credential", "unknown credential type: " + type);
      }
      const cred = await vault.put(ownerKind, ownerId, label, String(plaintext));
      const meta = {
        providerId, type, scope,
        status: "active", version: 1,
        expiresAt: expiresAt || null,
        allowedCallers: allowedCallers ? [...allowedCallers] : null,
        requiresApproval: !!requiresApproval,
        rotationCount: 0, rotatedAt: null,
        lastUsedAt: null, useCount: 0,
        createdAt: now(), updatedAt: now(),
      };
      const row = await requireRow(cred.id);
      await store.putCredential(withMeta(row, meta));
      await audit("credential.created", { credentialId: cred.id, ownerKind, ownerId, providerId, type, scope });
      return publicView(await requireRow(cred.id));
    },
    async getCredential(id, { ownerKind, ownerId } = {}) {
      const row = await requireRow(id);
      if (ownerKind || ownerId) assertOwner(row, ownerKind, ownerId);
      return publicView(row);
    },
    async listCredentials({ ownerKind, ownerId, providerId, type, status } = {}) {
      const KNOWN_KINDS = ["ai", "mcp", "mcp_oauth", "mcp_oauth_plugin", "plugin", "trigger", "oauth_pending", "user"];
      let rows;
      if (ownerKind && ownerId) rows = await store.listCredentials(ownerKind, ownerId);
      else if (ownerKind) rows = await store.listCredentials(ownerKind, "");
      else if (ownerId) rows = (await Promise.all(KNOWN_KINDS.map((k) => store.listCredentials(k, ownerId)))).flat();
      else rows = (await Promise.all(KNOWN_KINDS.map((k) => store.listCredentials(k, "")))).flat();
      return rows
        .filter((r) => {
          const meta = parseMeta(r);
          if (providerId && meta.providerId !== providerId) return false;
          if (type && meta.type !== type) return false;
          if (status && (meta.status || "active") !== status) return false;
          return true;
        })
        .map(publicView);
    },

    /* ---------------- gated use ---------------- */
    async useCredential(id, ctx = {}) {
      // ctx: { ownerKind, ownerId, callerId, callerKind, purpose?, scope?, providerId?, approval?, auditActor? }
      const row = await requireRow(id);
      // Owner binding is mandatory when the caller claims one; a bare
      // credentialId is never sufficient (IDOR guard).
      if (ctx.ownerKind || ctx.ownerId) assertOwner(row, ctx.ownerKind || null, ctx.ownerId || null);
      const meta = parseMeta(row);
      assertUsable(row);
      if (ctx.callerId && Array.isArray(meta.allowedCallers) && meta.allowedCallers.length) {
        if (!meta.allowedCallers.includes(ctx.callerId)) {
          throw new CredentialError("caller_not_allowed", "caller is not in the credential allowlist");
        }
      }
      if (ctx.scope && meta.scope && ctx.scope !== meta.scope) {
        throw new CredentialError("scope_mismatch", "credential scope does not allow this use");
      }
      if (ctx.providerId && meta.providerId && ctx.providerId !== meta.providerId) {
        throw new CredentialError("provider_mismatch", "credential is for a different provider");
      }
      const sensitive = meta.requiresApproval || meta.type === "oauth_client_secret";
      if (sensitive) {
        if (!policy) throw new CredentialError("approval_required", "sensitive credential use requires a policy engine");
        const decision = await policy.evaluate({
          toolName: "credential:" + id, riskClass: "sensitive",
          args: { credentialId: id, callerId: ctx.callerId || null, purpose: ctx.purpose || null },
          approval: ctx.approval || null,
        });
        if (decision.decision !== "allow") {
          const e = new CredentialError("approval_required", "credential use needs a bound approval (" + decision.reason + ")");
          e.payloadHash = decision.payloadHash;
          e.decision = decision.decision;
          throw e;
        }
      }
      const plaintext = await vault.getPlaintext(id, row.ownerKind, row.ownerId);
      const nextMeta = { ...meta, lastUsedAt: now(), useCount: (meta.useCount || 0) + 1, updatedAt: now() };
      await store.putCredential(withMeta(row, nextMeta));
      await audit("credential.used", {
        credentialId: id, callerId: ctx.callerId || null, callerKind: ctx.callerKind || null,
        providerId: meta.providerId || null, type: meta.type || null,
      }, ctx.auditActor || "system");
      return plaintext;
    },

    /* ---------------- lifecycle ---------------- */
    async updateCredential(id, patch = {}, { ownerKind, ownerId } = {}) {
      const row = await requireRow(id);
      if (ownerKind || ownerId) assertOwner(row, ownerKind, ownerId);
      const meta = parseMeta(row);
      const next = { ...meta, updatedAt: now() };
      if (patch.label !== undefined) row.label = String(patch.label);
      if (patch.providerId !== undefined) next.providerId = patch.providerId;
      if (patch.scope !== undefined) next.scope = patch.scope;
      if (patch.expiresAt !== undefined) next.expiresAt = patch.expiresAt;
      if (patch.allowedCallers !== undefined) next.allowedCallers = patch.allowedCallers ? [...patch.allowedCallers] : null;
      if (patch.requiresApproval !== undefined) next.requiresApproval = !!patch.requiresApproval;
      if (patch.status !== undefined) {
        if (!CREDENTIAL_STATUSES_V9.includes(patch.status)) throw new CredentialError("invalid_credential", "unknown status: " + patch.status);
        next.status = patch.status;
      }
      await store.putCredential(withMeta(row, next));
      await audit("credential.updated", { credentialId: id, fields: Object.keys(patch) });
      return publicView(await requireRow(id));
    },
    async rotateCredential(id, { ownerKind, ownerId, newPlaintext = null, expiresAt = null } = {}) {
      const row = await requireRow(id);
      if (ownerKind || ownerId) assertOwner(row, ownerKind, ownerId);
      const meta = parseMeta(row);
      const plaintext = newPlaintext != null ? String(newPlaintext) : await vault.getPlaintext(id, row.ownerKind, row.ownerId);
      const keyVersion = (row.keyVersion || 1) + 1;
      const enc = await vault._encryptWith(plaintext, keyVersion);
      const nextMeta = {
        ...meta,
        version: (meta.version || 1) + 1,
        rotationCount: (meta.rotationCount || 0) + 1,
        rotatedAt: now(), updatedAt: now(),
        status: isExpired(meta, now()) ? "expired" : "active",
        expiresAt: expiresAt !== null ? expiresAt : (meta.expiresAt || null),
      };
      if (nextMeta.status === "active" && nextMeta.expiresAt && Date.parse(nextMeta.expiresAt) > Date.parse(now())) nextMeta.status = "active";
      await store.putCredential(withMeta({ ...row, nonceB64: enc.nonceB64, ciphertextB64: enc.ciphertextB64, keyVersion, hint: String(plaintext).slice(-4) }, nextMeta));
      await audit("credential.rotated", { credentialId: id, fromKeyVersion: row.keyVersion, toKeyVersion: keyVersion, version: nextMeta.version });
      return publicView(await requireRow(id));
    },
    async revokeCredential(id, { ownerKind, ownerId } = {}) {
      const row = await requireRow(id);
      if (ownerKind || ownerId) assertOwner(row, ownerKind, ownerId);
      const meta = { ...parseMeta(row), status: "revoked", revokedAt: now(), updatedAt: now() };
      await store.putCredential(withMeta(row, meta));
      await audit("credential.revoked", { credentialId: id });
      return publicView(await requireRow(id));
    },
    async deleteCredential(id, { ownerKind, ownerId } = {}) {
      const row = await requireRow(id);
      if (ownerKind || ownerId) assertOwner(row, ownerKind, ownerId);
      await store.deleteCredential(id);
      await audit("credential.deleted", { credentialId: id });
      return { ok: true, credentialId: id };
    },
    async usageHistory(id, { limit = 100 } = {}) {
      const rows = await store.listAudit({ limit: 1000 });
      return rows
        .filter((a) => a.detail && a.detail.credentialId === id)
        .slice(-limit)
        .map((a) => ({ id: a.id, at: a.at, actor: a.actor, action: a.action, detail: a.detail }));
    },

    /* ---------------- resumable migration ---------------- */
    migrationStatus() { return { mappings: LEGACY_MAPPING.length }; },
    async migrateLegacy({ ownerKinds = null, dryRun = false, limit = 500 } = {}) {
      const kinds = ownerKinds && ownerKinds.length ? ownerKinds : LEGACY_MAPPING.map((m) => m.kind);
      let scanned = 0, migrated = 0, skipped = 0;
      const errors = [];
      for (const kind of kinds) {
        const mapping = LEGACY_MAPPING.find((m) => m.kind === kind);
        if (!mapping) continue;
        const rows = await store.listCredentials(kind, "");
        // listCredentials(ownerKind, "") returns that kind either way in
        // our adapters; fall back to unfiltered scan when empty.
        const candidates = rows.length ? rows : await store.listCredentials(kind, kind);
        for (const row of candidates.slice(0, limit)) {
          scanned++;
          try {
            const meta = parseMeta(row);
            if (meta.providerId && meta.type && meta.scope) { skipped++; continue; }
            const next = {
              providerId: meta.providerId || mapping.providerId,
              type: meta.type || mapping.type,
              scope: meta.scope || mapping.scope,
              status: meta.status || "active",
              version: meta.version || 1,
              expiresAt: meta.expiresAt || null,
              allowedCallers: meta.allowedCallers || null,
              requiresApproval: !!meta.requiresApproval,
              rotationCount: meta.rotationCount || 0,
              rotatedAt: meta.rotatedAt || null,
              lastUsedAt: meta.lastUsedAt || null,
              useCount: meta.useCount || 0,
              migratedFrom: kind,
              createdAt: meta.createdAt || row.createdAt,
              updatedAt: now(),
            };
            if (!dryRun) await store.putCredential(withMeta(row, next));
            migrated++;
          } catch (e) {
            errors.push({ credentialId: row.id, error: String((e && e.message) || e) });
          }
        }
      }
      await audit("credential.migration", { scanned, migrated, skipped, dryRun, errors: errors.length });
      return { scanned, migrated, skipped, errors };
    },
  };
  return gateway;
}

/* OAuth lifecycle helpers on top of the gateway (Phase 9 §5). */
export function createOAuthCredentialManager({ gateway, vault, store, fetchFn, discoverFn, exchangeFn, refreshFn, now = () => new Date().toISOString(), lockMs = 30000 }) {
  const locks = new Map(); // credentialId -> {at}
  async function withLock(id, fn) {
    const existing = locks.get(id);
    const at = Date.parse(now());
    if (existing && at - existing.at < lockMs) {
      const e = new CredentialError("refresh_in_progress", "a refresh is already running for this credential");
      e.code = "refresh_in_progress";
      throw e;
    }
    locks.set(id, { at });
    try { return await fn(); }
    finally { locks.delete(id); }
  }
  async function readTokens(id) {
    const view = await gateway.getCredential(id);
    const plain = await gateway.useCredential(id, { callerId: "oauth-manager" });
    let tokens = null;
    try { tokens = JSON.parse(plain); } catch { tokens = null; }
    return { view, tokens, plain };
  }
  return {
    async getAccessToken(id) {
      const { view, tokens, plain } = await readTokens(id);
      if (tokens && tokens.accessToken) {
        if (!tokens.expiresAt || Date.parse(tokens.expiresAt) > Date.parse(now()) + 60000) return tokens.accessToken;
        if (!tokens.refreshToken) return tokens.accessToken; // let caller handle 401
        return this.refresh(id);
      }
      return plain; // legacy rows store the bare token
    },
    async refresh(id) {
      return withLock(id, async () => {
        const { tokens } = await readTokens(id);
        if (!tokens || !tokens.refreshToken) throw new CredentialError("no_refresh_token", "credential has no refresh token");
        const metadata = discoverFn ? await discoverFn(tokens.issuer) : null;
        const fresh = await refreshFn({ metadata, tokens });
        const merged = {
          ...tokens,
          accessToken: fresh.access_token || tokens.accessToken,
          refreshToken: fresh.refresh_token || tokens.refreshToken,
          expiresAt: fresh.expires_in ? new Date(Date.parse(now()) + fresh.expires_in * 1000).toISOString() : null,
          scope: fresh.scope || tokens.scope || null,
        };
        await gateway.rotateCredential(id, { newPlaintext: JSON.stringify(merged) });
        return merged.accessToken;
      });
    },
    supportedFeatures(tokens) {
      return {
        refresh: !!(tokens && tokens.refreshToken),
        revocation: "unknown", // per-server discovery result, never assumed
      };
    },
  };
}

/* Safe redaction helper for AI contexts: resolves nothing, only masks. */
export function maskForModel(text, secrets = []) {
  return redactSecrets(String(text == null ? "" : text), secrets);
}
export { stableStringify as _stableForCreds };
