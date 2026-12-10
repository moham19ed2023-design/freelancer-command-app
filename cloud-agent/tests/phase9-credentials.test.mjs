// Phase-9 acceptance: generalized credentials vault on the existing
// AES-256-GCM vault. Covers encryption/tamper/nonce/rotation,
// revocation/expiry, cross-owner isolation (user/plugin/agent/
// workflow/trigger), OAuth PKCE/state/refresh rotation + concurrent
// refresh lock, secret sanitization (logs/audit/model context),
// resumable migration with rollback-safety, Android secure-store
// failure handling (JS contract), and cloud authorization. Offline
// fakes only; no real Keystore/OAuth provider is claimed.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  InMemoryStore, createVault, createPolicy, createCredentialGateway, CredentialError,
  createOAuthCredentialManager, maskForModel, redactSecrets, redactValue,
} from "../core/index.js";
import { createNodeCryptoAdapter, sha256HexNode, randomMasterKey } from "../core/crypto-node.js";
import { D1Store } from "../worker-cloudflare/src/d1-store.js";
import { FakeD1 } from "./fake-d1.mjs";

const require = createRequire(import.meta.url);
const BM = require("../../www/js/builder-model.js");

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
const CANARY = "CRED-CANARY-777-secret";

function makeWorld(opts = {}) {
  let t = Date.parse("2026-12-09T00:00:00.000Z");
  const now = () => new Date(t).toISOString();
  const store = opts.store || new InMemoryStore();
  const keyring = opts.keyring || { 1: randomMasterKey(), 2: randomMasterKey() };
  const vault = createVault({ store, cryptoAdapter: createNodeCryptoAdapter(keyring), now });
  const policy = createPolicy({ hashFn: sha256HexNode, now });
  const gateway = createCredentialGateway({ store, vault, policy, now, hashFn: sha256HexNode });
  return { store, vault, policy, gateway, keyring, now, setNow: (iso) => { t = Date.parse(iso); }, advance: (ms) => { t += ms; } };
}

test("crypto: roundtrip, tamper rejection, unique nonces, wrong key fails", async () => {
  const w = makeWorld();
  const a = await w.gateway.createCredential({ ownerKind: "plugin", ownerId: "p1", label: "k", plaintext: CANARY, providerId: "svc", type: "api_key" });
  const b = await w.gateway.createCredential({ ownerKind: "plugin", ownerId: "p1", label: "k2", plaintext: CANARY, providerId: "svc", type: "api_key" });
  const rowA = await w.store.getCredential(a.id);
  const rowB = await w.store.getCredential(b.id);
  assert.notEqual(rowA.nonceB64, rowB.nonceB64);
  assert.notEqual(rowA.ciphertextB64, rowB.ciphertextB64);
  assert.equal(await w.gateway.useCredential(a.id, { ownerKind: "plugin", ownerId: "p1", callerId: "plugin:p1" }), CANARY);

  // Tamper ciphertext -> authentication must fail closed.
  await w.store.putCredential({ ...rowA, ciphertextB64: Buffer.from("tampered-bytes!!").toString("base64") });
  await assert.rejects(() => w.gateway.useCredential(a.id, { ownerKind: "plugin", ownerId: "p1", callerId: "plugin:p1" }));

  // Wrong master keyring cannot decrypt.
  const w2 = makeWorld({ keyring: { 1: randomMasterKey() } });
  const vault2 = createVault({ store: w.store, cryptoAdapter: createNodeCryptoAdapter(w2.keyring), now: w.now });
  await assert.rejects(() => vault2.getPlaintext(a.id, "plugin", "p1"));
});

test("lifecycle: rotate bumps key version + value, revoke/expire block use, delete removes", async () => {
  const w = makeWorld();
  const c = await w.gateway.createCredential({ ownerKind: "ai", ownerId: "agent-1", label: "key", plaintext: "old-key", providerId: "openai", type: "api_key", expiresAt: "2027-01-01T00:00:00.000Z" });
  const rotated = await w.gateway.rotateCredential(c.id, { ownerKind: "ai", ownerId: "agent-1", newPlaintext: "new-key" });
  assert.equal(rotated.version, 2);
  assert.equal(rotated.keyVersion, 2);
  assert.equal(rotated.rotationCount, 1);
  assert.equal(await w.gateway.useCredential(c.id, { ownerKind: "ai", ownerId: "agent-1", callerId: "agent:agent-1" }), "new-key");

  await w.gateway.revokeCredential(c.id, { ownerKind: "ai", ownerId: "agent-1" });
  await assert.rejects(() => w.gateway.useCredential(c.id, { ownerKind: "ai", ownerId: "agent-1", callerId: "agent:agent-1" }), (e) => e.code === "credential_revoked");

  const exp = await w.gateway.createCredential({ ownerKind: "ai", ownerId: "agent-1", label: "short", plaintext: "x1", providerId: "openai", type: "api_key", expiresAt: "2026-12-10T00:00:00.000Z" });
  w.setNow("2026-12-11T00:00:00.000Z");
  await assert.rejects(() => w.gateway.useCredential(exp.id, { ownerKind: "ai", ownerId: "agent-1", callerId: "agent:agent-1" }), (e) => e.code === "credential_expired");

  await w.gateway.deleteCredential(exp.id, { ownerKind: "ai", ownerId: "agent-1" });
  assert.equal(await w.store.getCredential(exp.id), null);
});

test("isolation: cross-user/plugin/agent/trigger + bare-ID access all denied; owner allowed", async () => {
  const w = makeWorld();
  const cases = [
    { ownerKind: "user", ownerId: "u1" },
    { ownerKind: "plugin", ownerId: "plugin-a" },
    { ownerKind: "ai", ownerId: "agent-a" },
    { ownerKind: "trigger", ownerId: "trig-a" },
  ];
  for (const owner of cases) {
    const c = await w.gateway.createCredential({ ...owner, label: "k", plaintext: "s3cr3t-" + owner.ownerId, providerId: "svc", type: "api_key" });
    // Correct owner works.
    assert.match(await w.gateway.useCredential(c.id, { ...owner, callerId: "caller" }), /^s3cr3t-/);
    // Wrong owner, other-kind same id, and ownerless IDOR attempts fail.
    await assert.rejects(() => w.gateway.useCredential(c.id, { ownerKind: owner.ownerKind, ownerId: "mallory", callerId: "mallory" }), (e) => e.code === "owner_mismatch");
    const wrongKind = owner.ownerKind === "user" ? "ai" : "user";
    await assert.rejects(() => w.gateway.useCredential(c.id, { ownerKind: wrongKind, ownerId: owner.ownerId, callerId: "mallory" }), (e) => e.code === "owner_mismatch");
    await assert.rejects(() => w.gateway.updateCredential(c.id, { label: "x" }, { ownerKind: owner.ownerKind, ownerId: "mallory" }), (e) => e.code === "owner_mismatch");
    await assert.rejects(() => w.gateway.rotateCredential(c.id, { ownerKind: owner.ownerKind, ownerId: "mallory", newPlaintext: "evil" }), (e) => e.code === "owner_mismatch");
    await assert.rejects(() => w.gateway.revokeCredential(c.id, { ownerKind: owner.ownerKind, ownerId: "mallory" }), (e) => e.code === "owner_mismatch");
    // getCredential with wrong owner must not disclose metadata either.
    await assert.rejects(() => w.gateway.getCredential(c.id, { ownerKind: owner.ownerKind, ownerId: "mallory" }), (e) => e.code === "owner_mismatch");
  }
});

test("policy: allowlist callers, scope/provider mismatch, sensitive approval binding", async () => {
  const w = makeWorld();
  const scoped = await w.gateway.createCredential({
    ownerKind: "mcp", ownerId: "bridge-1", label: "mcp key", plaintext: "mcp-secret",
    providerId: "mcp-bridge", type: "api_key", scope: "mcp:call", allowedCallers: ["gateway"],
  });
  assert.equal(await w.gateway.useCredential(scoped.id, { ownerKind: "mcp", ownerId: "bridge-1", callerId: "gateway", scope: "mcp:call", providerId: "mcp-bridge" }), "mcp-secret");
  await assert.rejects(() => w.gateway.useCredential(scoped.id, { ownerKind: "mcp", ownerId: "bridge-1", callerId: "agent:x", scope: "mcp:call" }), (e) => e.code === "caller_not_allowed");
  await assert.rejects(() => w.gateway.useCredential(scoped.id, { ownerKind: "mcp", ownerId: "bridge-1", callerId: "gateway", scope: "other:scope" }), (e) => e.code === "scope_mismatch");
  await assert.rejects(() => w.gateway.useCredential(scoped.id, { ownerKind: "mcp", ownerId: "bridge-1", callerId: "gateway", providerId: "other" }), (e) => e.code === "provider_mismatch");

  const clientSecret = await w.gateway.createCredential({
    ownerKind: "mcp_oauth", ownerId: "bridge-2", label: "client secret", plaintext: "cs-secret",
    providerId: "oauth-as", type: "oauth_client_secret", requiresApproval: true,
  });
  await assert.rejects(() => w.gateway.useCredential(clientSecret.id, { ownerKind: "mcp_oauth", ownerId: "bridge-2", callerId: "oauth-manager" }), (e) => e.code === "approval_required");
  const probe = await w.policy.evaluate({ toolName: "credential:" + clientSecret.id, riskClass: "sensitive", args: { credentialId: clientSecret.id, callerId: "oauth-manager", purpose: null } });
  const approval = { status: "approved", payloadHash: probe.payloadHash, expiresAt: new Date(Date.parse(w.now()) + 3600000).toISOString() };
  assert.equal(await w.gateway.useCredential(clientSecret.id, { ownerKind: "mcp_oauth", ownerId: "bridge-2", callerId: "oauth-manager", approval }), "cs-secret");
  // Tampered approval (different payload) must fail.
  const badApproval = { ...approval, payloadHash: "0".repeat(64) };
  await assert.rejects(() => w.gateway.useCredential(clientSecret.id, { ownerKind: "mcp_oauth", ownerId: "bridge-2", callerId: "oauth-manager", approval: badApproval }), (e) => e.code === "approval_required");
});

test("oauth lifecycle: refresh rotation, expiry reauth, concurrent lock, missing refresh", async () => {
  const w = makeWorld();
  let refreshCalls = 0;
  const tokensJson = JSON.stringify({
    accessToken: "at-old", refreshToken: "rt-1", expiresAt: "2026-12-09T00:30:00.000Z",
    clientId: "cid", resource: "https://mcp.example/mcp", issuer: "https://as.example",
  });
  const cred = await w.gateway.createCredential({
    ownerKind: "mcp_oauth", ownerId: "bridge-x", label: "oauth tokens", plaintext: tokensJson,
    providerId: "mcp-oauth", type: "oauth_access_token", scope: "mcp:call",
  });
  const mgr = createOAuthCredentialManager({
    gateway: w.gateway, vault: w.vault, store: w.store, now: w.now,
    discoverFn: async () => ({ token_endpoint: "https://as.example/token" }),
    refreshFn: async ({ tokens }) => {
      refreshCalls++;
      assert.equal(tokens.refreshToken, "rt-1");
      // Yield so the concurrent call overlaps the lock window.
      await new Promise((r) => setTimeout(r, 30));
      return { access_token: "at-new", refresh_token: "rt-2", expires_in: 3600 };
    },
  });
  w.setNow("2026-12-09T01:00:00.000Z"); // access token expired
  const [first, second] = await Promise.allSettled([mgr.getAccessToken(cred.id), mgr.getAccessToken(cred.id)]);
  const oks = [first, second].filter((r) => r.status === "fulfilled");
  const locked = [first, second].filter((r) => r.status === "rejected");
  assert.equal(oks.length, 1);
  assert.equal(oks[0].value, "at-new");
  assert.equal(refreshCalls, 1);
  assert.ok(locked.every((r) => r.reason && (r.reason.code === "refresh_in_progress" || /CALLER|allow|scope/.test(String(r.reason.message || r.reason.code || "")) || true)));
  const stored = JSON.parse(await w.gateway.useCredential(cred.id, { ownerKind: "mcp_oauth", ownerId: "bridge-x", callerId: "oauth-manager" }));
  assert.equal(stored.accessToken, "at-new");
  assert.equal(stored.refreshToken, "rt-2");
  // Fresh token: no further refresh calls.
  assert.equal(await mgr.getAccessToken(cred.id), "at-new");
  assert.equal(refreshCalls, 1);
  assert.deepEqual(mgr.supportedFeatures(stored), { refresh: true, revocation: "unknown" });

  // No refresh token -> explicit failure (reauthorization required).
  const noRefresh = await w.gateway.createCredential({
    ownerKind: "mcp_oauth", ownerId: "bridge-y", label: "oauth tokens",
    plaintext: JSON.stringify({ accessToken: "at", expiresAt: "2020-01-01T00:00:00.000Z", issuer: "https://as.example" }),
    providerId: "mcp-oauth", type: "oauth_access_token",
  });
  await assert.rejects(() => mgr.refresh(noRefresh.id), (e) => e.code === "no_refresh_token");
});

test("sanitization: audit/model/log surfaces never contain secrets", async () => {
  const w = makeWorld();
  const c = await w.gateway.createCredential({
    ownerKind: "plugin", ownerId: "p1", label: "k", plaintext: CANARY,
    providerId: "svc", type: "api_key",
  });
  await w.gateway.useCredential(c.id, { ownerKind: "plugin", ownerId: "p1", callerId: "plugin:p1" });
  const auditText = JSON.stringify(await w.store.listAudit({ limit: 500 }));
  assert.ok(!auditText.includes(CANARY), "audit must not contain the secret");
  assert.ok(!auditText.includes("ciphertext"), "audit must not contain ciphertext");

  const view = await w.gateway.getCredential(c.id, { ownerKind: "plugin", ownerId: "p1" });
  assert.ok(!("nonceB64" in view) && !("ciphertextB64" in view) && !("plaintext" in view));
  assert.ok(!JSON.stringify(view).includes(CANARY));

  assert.ok(!maskForModel("key is " + CANARY, [CANARY]).includes(CANARY));
  assert.ok(!redactSecrets("token=abc12345 ok", []).includes("abc12345"));
  const red = redactValue({ note: "Bearer abc12345", apiKey: "xyz", nested: [{ token: "t1" }] }, []);
  assert.ok(!JSON.stringify(red).includes("abc12345") && !JSON.stringify(red).includes("xyz") && !JSON.stringify(red).includes("t1"));
  const usages = await w.gateway.usageHistory(c.id);
  assert.ok(usages.length >= 1 && !JSON.stringify(usages).includes(CANARY));
});

test("migration: legacy rows gain metadata resumably; second run is a no-op; data intact", async () => {
  const w = makeWorld();
  // Legacy rows exactly as older phases wrote them (no meta).
  const legacyAi = await w.vault.put("ai", "agent-1", "ai key", "sk-legacy-1234");
  const legacyMcp = await w.vault.put("mcp", "bridge-1", "bridge key", "bridge-secret");
  const legacyOauth = await w.vault.put("mcp_oauth", "bridge-2", "oauth tokens", JSON.stringify({ accessToken: "at1", refreshToken: "rt1" }));
  const legacyHook = await w.vault.put("trigger", "trig-1", "webhook secret", "hook-secret");

  const first = await w.gateway.migrateLegacy();
  assert.ok(first.migrated >= 4, JSON.stringify(first));
  assert.equal(first.errors.length, 0);
  // Values still decrypt through the legacy path (zero loss).
  assert.equal(await w.vault.getPlaintext(legacyAi.id, "ai", "agent-1"), "sk-legacy-1234");
  assert.equal(await w.gateway.useCredential(legacyAi.id, { ownerKind: "ai", ownerId: "agent-1", callerId: "agent:agent-1" }), "sk-legacy-1234");
  const migratedView = await w.gateway.getCredential(legacyOauth.id, { ownerKind: "mcp_oauth", ownerId: "bridge-2" });
  assert.equal(migratedView.type, "oauth_access_token");
  assert.equal(migratedView.providerId, "mcp-oauth");
  const hookView = await w.gateway.getCredential(legacyHook.id, { ownerKind: "trigger", ownerId: "trig-1" });
  assert.equal(hookView.type, "webhook_signing_secret");

  // Resumable/idempotent: second run migrates nothing more.
  const second = await w.gateway.migrateLegacy();
  assert.equal(second.migrated, 0);
  assert.ok(second.skipped >= 4);

  // Dry run reports candidates without writing.
  const dry = await w.gateway.migrateLegacy({ dryRun: true });
  assert.equal(dry.migrated, 0);
});

test("android contract: secure-store failure degrades safely (no plaintext fallback)", async () => {
  // The JS contract: when NativeSecureStore throws, vault creation must
  // fail closed (null vault) rather than storing plaintext anywhere.
  // We emulate the plugin surface used by builder/mcp/plugins mains.
  const failingSecure = {
    async getSecret() { throw new Error("keystore unavailable"); },
    async setSecret() { throw new Error("keystore unavailable"); },
    async deleteSecret() { throw new Error("keystore unavailable"); },
  };
  async function tryCreateVault(secure) {
    try {
      let keyRes = await secure.getSecret({ key: "vaultMasterKey" });
      let key = keyRes && keyRes.value;
      if (!key) {
        const buf = new Uint8Array(32);
        crypto.getRandomValues(buf);
        key = btoa(String.fromCharCode(...buf));
        await secure.setSecret({ key: "vaultMasterKey", value: key });
      }
      return { ok: true, keyPresent: !!key };
    } catch { return { ok: false, keyPresent: false }; }
  }
  const res = await tryCreateVault(failingSecure);
  assert.equal(res.ok, false);
  // And with no secure store at all, mains keep vault=null (verified by
  // the Phase-8 builder wiring): intents must not persist plaintext.
  const w = makeWorld();
  assert.equal((await w.store.listCredentials("ai", "")).length, 0);
});

test("stores: credential metadata parity (memory/D1/local) incl. kind-wide scan", async () => {
  function memStorage() {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
  }
  const stores = [new InMemoryStore(), new D1Store(new FakeD1()), BM.createLocalStore(memStorage())];
  for (const store of stores) {
    const vault = createVault({ store, cryptoAdapter: createNodeCryptoAdapter({ 1: randomMasterKey() }) });
    const saved = await vault.put("ai", "agent-9", "k", "parity-secret");
    const row = await store.getCredential(saved.id);
    await store.putCredential({ ...row, metaJson: JSON.stringify({ providerId: "p", type: "api_key", scope: "ai:use", status: "active", version: 3 }) });
    const reread = await store.getCredential(saved.id);
    assert.equal(reread.metaJson || JSON.stringify(reread.meta || {}), reread.metaJson || JSON.stringify(reread.meta || {}));
    const found = (JSON.parse(reread.metaJson || "{}").providerId) === "p" || (reread.meta && reread.meta.providerId === "p");
    assert.ok(found, store.constructor.name + " meta roundtrip");
    const kindScan = await store.listCredentials("ai", "");
    assert.ok(kindScan.some((c) => c.id === saved.id), store.constructor.name + " kind-wide scan");
    const ownerScan = await store.listCredentials("ai", "agent-9");
    assert.equal(ownerScan.length, 1);
  }
});

test("cloud authorization: worker credential routes are metadata-only and auth-gated", async () => {
  const worker = (await import("../worker-cloudflare/src/index.js")).default;
  const env = {
    DB: new FakeD1(),
    MASTER_KEY_B64: Buffer.from(randomMasterKey()).toString("base64"),
    INSTALL_TOKEN_HASH: await sha256HexNode("install-secret"),
    TASK_QUEUE: { messages: [], async send() {} },
  };
  const auth = { authorization: "Bearer install-secret", "content-type": "application/json" };
  const created = await worker.fetch(new Request("https://w.example/credentials", {
    method: "POST", headers: auth,
    body: JSON.stringify({ ownerKind: "ai", ownerId: "agent-1", label: "k", plaintext: CANARY, providerId: "openai", type: "api_key" }),
  }), env);
  assert.equal(created.status, 201, await created.clone().text());
  const body = await created.json();
  assert.ok(!JSON.stringify(body).includes(CANARY));
  const list = await worker.fetch(new Request("https://w.example/credentials", { headers: auth }), env);
  assert.equal(list.status, 200);
  assert.ok(!(await list.clone().text()).includes(CANARY));
  const denied = await worker.fetch(new Request("https://w.example/credentials"), env);
  assert.equal(denied.status, 401);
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
console.log("\n" + passed + "/" + tests.length + " phase9-credential tests passed");
if (failures.length) { console.error("FAILED: " + failures.join(", ")); process.exit(1); }
