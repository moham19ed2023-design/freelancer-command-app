// Phase-6 Part 2 acceptance: MCP OAuth discovery, PKCE, DCR,
// token exchange/refresh, worker start/callback routes — all against
// a fake authorization server (no real accounts or network).
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import {
  InMemoryStore, createVault, discoverProtectedResource, discoverAuthorizationServer,
  generatePkce, buildAuthorizationRequest, registerDynamicClient,
  exchangeAuthorizationCode, refreshAccessToken, createOAuthTokenRefresher,
  OAUTH_TOKEN_OWNER_KIND, SsrfError,
} from "../core/index.js";
import { createNodeCryptoAdapter, sha256HexNode } from "../core/crypto-node.js";
import worker from "../worker-cloudflare/src/index.js";

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function resJson(data, status = 200, headersMap = {}) {
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: (n) => headersMap[String(n).toLowerCase()] || null },
    json: async () => data,
  };
}
function makeFakeAs() {
  const calls = [];
  const tokenForms = [];
  async function fakeFetch(url, init = {}) {
    const u = new URL(url);
    const method = init.method || "GET";
    calls.push({ url: String(url), method });
    if (u.hostname === "cloudflare-dns.com") {
      const name = u.searchParams.get("name");
      const type = u.searchParams.get("type") === "AAAA" ? 28 : 1;
      return resJson({ Answer: [{ name, type, TTL: 300, data: type === 28 ? "2606:4700:4700::1111" : "1.1.1.1" }] });
    }
    if (u.hostname === "mcp.example.com" && u.pathname === "/mcp" && method === "GET") {
      return resJson({ error: "unauthorized" }, 401, {
        "www-authenticate": 'Bearer resource_metadata="https://mcp.example.com/.well-known/oauth-protected-resource", scope="files:read"',
      });
    }
    if (u.hostname === "mcp.example.com" && u.pathname === "/.well-known/oauth-protected-resource") {
      return resJson({ resource: "https://mcp.example.com/mcp", authorization_servers: ["https://as.example.com"], scopes_supported: ["files:read"] });
    }
    if (u.hostname === "as.example.com" && u.pathname === "/.well-known/openid-configuration") {
      return resJson({
        issuer: "https://as.example.com",
        authorization_endpoint: "https://as.example.com/authorize",
        token_endpoint: "https://as.example.com/token",
        registration_endpoint: "https://as.example.com/register",
        scopes_supported: ["files:read"],
      });
    }
    if (u.hostname === "as.example.com" && u.pathname === "/register" && method === "POST") {
      const body = JSON.parse(String(init.body || "{}"));
      calls.push({ dcrBody: body });
      return resJson({ client_id: "dcr-client-1" }, 201);
    }
    if (u.hostname === "as.example.com" && u.pathname === "/token" && method === "POST") {
      const form = new URLSearchParams(String(init.body || ""));
      tokenForms.push(form);
      if (form.get("grant_type") === "refresh_token") {
        return resJson({ access_token: "at-2", refresh_token: "rt-2", expires_in: 3600 });
      }
      return resJson({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 });
    }
    return resJson({ success: false, errors: [{ message: "unmocked " + url }] }, 404);
  }
  return { fetchFn: fakeFetch, calls, tokenForms };
}

test("oauth: protected-resource discovery via WWW-Authenticate", async () => {
  const fake = makeFakeAs();
  const disc = await discoverProtectedResource("https://mcp.example.com/mcp", { fetchFn: fake.fetchFn });
  assert.equal(disc.resource, "https://mcp.example.com/mcp");
  assert.deepEqual(disc.authorizationServers, ["https://as.example.com"]);
  assert.deepEqual(disc.scopesSupported, ["files:read"]);
  assert.equal(disc.via, "www-authenticate");
});

test("oauth: AS discovery + PKCE S256 + authorize URL carries resource indicator", async () => {
  const fake = makeFakeAs();
  const meta = await discoverAuthorizationServer("https://as.example.com", { fetchFn: fake.fetchFn });
  assert.equal(meta.token_endpoint, "https://as.example.com/token");
  const pkce = await generatePkce({ randomBytesFn: (n) => new Uint8Array(Buffer.alloc(n, 7)) });
  assert.equal(pkce.codeVerifier.length, 43);
  const expectedChallenge = createHash("sha256").update(pkce.codeVerifier, "utf8").digest("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  assert.equal(pkce.codeChallenge, expectedChallenge);
  const url = new URL(buildAuthorizationRequest({
    metadata: meta, resource: "https://mcp.example.com/mcp", clientId: "dcr-client-1",
    redirectUri: "https://worker.example/bridges/b1/oauth/callback",
    scopes: ["files:read"], state: "state-123", codeChallenge: pkce.codeChallenge,
  }));
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("resource"), "https://mcp.example.com/mcp");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  assert.equal(url.searchParams.get("code_challenge"), expectedChallenge);
  assert.equal(url.searchParams.get("state"), "state-123");
});

test("oauth: DCR + code exchange sends verifier and resource", async () => {
  const fake = makeFakeAs();
  const meta = await discoverAuthorizationServer("https://as.example.com", { fetchFn: fake.fetchFn });
  const reg = await registerDynamicClient({
    metadata: meta, redirectUris: ["https://worker.example/bridges/b1/oauth/callback"], fetchFn: fake.fetchFn,
  });
  assert.equal(reg.clientId, "dcr-client-1");
  const pkce = await generatePkce();
  const tokens = await exchangeAuthorizationCode({
    metadata: meta, clientId: reg.clientId, code: "code-123", codeVerifier: pkce.codeVerifier,
    redirectUri: "https://worker.example/bridges/b1/oauth/callback",
    resource: "https://mcp.example.com/mcp", fetchFn: fake.fetchFn,
  });
  assert.equal(tokens.access_token, "at-1");
  const form = fake.tokenForms.at(-1);
  assert.equal(form.get("grant_type"), "authorization_code");
  assert.equal(form.get("resource"), "https://mcp.example.com/mcp");
  assert.equal(form.get("code_verifier"), pkce.codeVerifier);
  assert.equal(form.get("client_id"), "dcr-client-1");
});

test("oauth: refresher rotates expired tokens and repoints the bridge credential", async () => {
  const fake = makeFakeAs();
  const store = new InMemoryStore();
  const vault = createVault({ store, cryptoAdapter: createNodeCryptoAdapter({ 1: randomBytes(32) }) });
  const bridge = {
    id: "bridge1", name: "AS", url: "https://mcp.example.com/mcp", trustTier: "L0_unverified",
    authKind: "oauth", credentialId: null, enabled: true, status: "discovered",
    createdAt: "2026-12-09T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z",
  };
  await store.putBridge(bridge);
  const cred = await vault.put(OAUTH_TOKEN_OWNER_KIND, "bridge1", "oauth tokens", JSON.stringify({
    accessToken: "at-old", refreshToken: "rt-1", expiresAt: "2020-01-01T00:00:00.000Z",
    clientId: "dcr-client-1", clientSecret: null, resource: "https://mcp.example.com/mcp", issuer: "https://as.example.com",
  }));
  await store.putBridge({ ...bridge, credentialId: cred.id });
  const refresher = createOAuthTokenRefresher({ vault, store, fetchFn: fake.fetchFn });
  const fresh = await refresher(await store.getBridge("bridge1"));
  assert.equal(fresh, "at-2");
  const updated = await store.getBridge("bridge1");
  assert.notEqual(updated.credentialId, cred.id);
  assert.equal(await store.getCredential(cred.id), null);
  const plain = JSON.parse(await vault.getPlaintext(updated.credentialId, OAUTH_TOKEN_OWNER_KIND, "bridge1"));
  assert.equal(plain.accessToken, "at-2");
  assert.equal(plain.refreshToken, "rt-2");
});

test("oauth: SSRF guard rejects metadata/loopback targets before discovery fetch", async () => {
  const fake = makeFakeAs();
  await assert.rejects(() => discoverProtectedResource("https://169.254.169.254/latest/meta-data", { fetchFn: fake.fetchFn }), SsrfError);
  assert.equal(fake.calls.length, 0);
});

test("worker oauth routes: start issues PKCE URL, callback stores tokens (state-guarded)", async () => {
  const fake = makeFakeAs();
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake.fetchFn;
  try {
    const store = new InMemoryStore();
    const masterKeyB64 = randomBytes(32).toString("base64");
    const env = {
      MEMORY_STORE: store, MASTER_KEY_B64: masterKeyB64,
      INSTALL_TOKEN_HASH: await sha256HexNode("install-secret"),
      TASK_QUEUE: { messages: [], async send(m) { this.messages.push(m); } },
    };
    await store.putBridge({
      id: "bridge1", name: "AS Bridge", url: "https://mcp.example.com/mcp", trustTier: "L0_unverified",
      authKind: "none", credentialId: null, enabled: true, status: "pending_test",
      createdAt: "2026-12-09T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z",
    });
    const auth = { authorization: "Bearer install-secret", "content-type": "application/json" };
    const startRes = await worker.fetch(new Request("https://worker.example/bridges/bridge1/oauth/start", { method: "POST", headers: auth, body: "{}" }), env);
    assert.equal(startRes.status, 200);
    const start = await startRes.json();
    assert.equal(start.clientId, "dcr-client-1");
    const authUrl = new URL(start.authorizeUrl);
    assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authUrl.searchParams.get("resource"), "https://mcp.example.com/mcp");
    assert.equal(authUrl.searchParams.get("state"), start.state);
    // Wrong state must be refused (and needs no install token: browser redirect).
    const badCb = await worker.fetch(new Request("https://worker.example/bridges/bridge1/oauth/callback?code=abc&state=WRONG"), env);
    assert.equal(badCb.status, 400);
    const cb = await worker.fetch(new Request("https://worker.example/bridges/bridge1/oauth/callback?code=code-123&state=" + encodeURIComponent(start.state)), env);
    assert.equal(cb.status, 200);
    const bridge = await store.getBridge("bridge1");
    assert.equal(bridge.authKind, "oauth");
    const vault = createVault({ store, cryptoAdapter: createNodeCryptoAdapter({ 1: Buffer.from(masterKeyB64, "base64") }) });
    const plain = JSON.parse(await vault.getPlaintext(bridge.credentialId, OAUTH_TOKEN_OWNER_KIND, "bridge1"));
    assert.equal(plain.accessToken, "at-1");
    assert.equal(plain.refreshToken, "rt-1");
  } finally {
    globalThis.fetch = realFetch;
  }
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
    console.error(String((e && e.stack) || e).split("\n").slice(0, 6).join("\n"));
  }
}
console.log("\n" + passed + "/" + tests.length + " phase6-oauth tests passed");
if (failures.length) { console.error("FAILED: " + failures.join(", ")); process.exit(1); }
