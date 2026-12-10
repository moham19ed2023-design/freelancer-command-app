// MCP OAuth support per the current MCP authorization specification:
// protected-resource discovery (RFC 9728 via WWW-Authenticate or the
// .well-known URI), authorization-server metadata discovery (RFC 8414 /
// OIDC), PKCE S256 (mandatory), RFC 8707 resource indicators in both
// authorize and token requests, and dynamic client registration
// (RFC 7591) when the AS advertises it. All HTTP goes through the
// caller-supplied guarded fetch (SSRF-checked in production wiring).
import { validateBridgeUrl } from "./ssrf.js";

export const OAUTH_TOKEN_OWNER_KIND = "mcp_oauth";
export const OAUTH_PENDING_KIND = "mcp_oauth_pending";

function b64url(bytes) {
  let s = "";
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (const b of buf) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function defaultRandomBytes(n) {
  const buf = new Uint8Array(n);
  (globalThis.crypto && globalThis.crypto.getRandomValues
    ? globalThis.crypto.getRandomValues(buf)
    : null);
  if (!buf.some((x) => x !== 0)) {
    // Node-only fallback path is exercised via injected randomBytesFn in tests.
    throw new Error("secure random unavailable");
  }
  return buf;
}
async function sha256Bytes(text) {
  if (!globalThis.crypto || !globalThis.crypto.subtle) throw new Error("sha256 unavailable (WebCrypto required)");
  const d = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return new Uint8Array(d);
}

async function fetchJson(fetchFn, url, init = {}) {
  validateBridgeUrl(url);
  const res = await fetchFn(url, init);
  const data = res && typeof res.json === "function" ? await res.json().catch(() => null) : null;
  return { res, data };
}

export async function discoverProtectedResource(mcpUrl, { fetchFn } = {}) {
  if (typeof fetchFn !== "function") throw new Error("oauth discovery requires fetchFn");
  const target = validateBridgeUrl(mcpUrl);
  // 1) Probe the endpoint: a 401 WWW-Authenticate may point at metadata.
  try {
    const probe = await fetchFn(target.toString(), { method: "GET", headers: { accept: "application/json" } });
    if (probe && probe.status === 401 && probe.headers && typeof probe.headers.get === "function") {
      const header = probe.headers.get("www-authenticate") || "";
      const m = header.match(/resource_metadata="([^"]+)"/i);
      if (m) {
        const { res, data } = await fetchJson(fetchFn, m[1], { method: "GET" });
        if (res.ok && data) {
          return {
            resource: data.resource || target.toString(),
            authorizationServers: data.authorization_servers || [],
            scopesSupported: data.scopes_supported || [],
            via: "www-authenticate",
          };
        }
      }
    }
  } catch { /* fall through to well-known discovery */ }
  // 2) Well-known locations (endpoint-path form, then root form).
  const candidates = [];
  if (target.pathname && target.pathname !== "/") {
    candidates.push(target.origin + "/.well-known/oauth-protected-resource" + target.pathname);
  }
  candidates.push(target.origin + "/.well-known/oauth-protected-resource");
  for (const url of candidates) {
    try {
      const { res, data } = await fetchJson(fetchFn, url, { method: "GET" });
      if (res.ok && data && (data.authorization_servers || data.resource)) {
        return {
          resource: data.resource || target.toString(),
          authorizationServers: data.authorization_servers || [],
          scopesSupported: data.scopes_supported || [],
          via: "well-known",
        };
      }
    } catch { /* try next candidate */ }
  }
  return { resource: target.toString(), authorizationServers: [], scopesSupported: [], via: "none" };
}

export async function discoverAuthorizationServer(issuer, { fetchFn } = {}) {
  if (typeof fetchFn !== "function") throw new Error("oauth discovery requires fetchFn");
  const iss = validateBridgeUrl(issuer);
  const suffix = iss.pathname && iss.pathname !== "/" ? iss.pathname : "";
  const candidates = [
    iss.origin + "/.well-known/openid-configuration" + suffix,
    iss.origin + "/.well-known/oauth-authorization-server" + suffix,
  ];
  for (const url of candidates) {
    try {
      const { res, data } = await fetchJson(fetchFn, url, { method: "GET" });
      if (res.ok && data && data.authorization_endpoint && data.token_endpoint) {
        return { ...data, issuer: data.issuer || issuer };
      }
    } catch { /* try next candidate */ }
  }
  throw new Error("oauth_discovery_failed: no authorization server metadata at " + issuer);
}

export async function generatePkce({ randomBytesFn = defaultRandomBytes } = {}) {
  const codeVerifier = b64url(randomBytesFn(32));
  const challenge = b64url(await sha256Bytes(codeVerifier));
  return { codeVerifier, codeChallenge: challenge, method: "S256" };
}

export function buildAuthorizationRequest({ metadata, resource, clientId, redirectUri, scopes = [], state, codeChallenge }) {
  if (!metadata || !metadata.authorization_endpoint) throw new Error("oauth metadata missing authorization_endpoint");
  if (!codeChallenge) throw new Error("pkce_required: code_challenge is mandatory");
  const url = new URL(metadata.authorization_endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  if (resource) url.searchParams.set("resource", resource);
  if (scopes && scopes.length) url.searchParams.set("scope", scopes.join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

async function postTokenRequest(metadata, params, { clientId, clientSecret, fetchFn }) {
  if (!metadata || !metadata.token_endpoint) throw new Error("oauth metadata missing token_endpoint");
  validateBridgeUrl(metadata.token_endpoint);
  const headers = { "content-type": "application/x-www-form-urlencoded" };
  const form = new URLSearchParams(params);
  if (clientSecret) {
    headers.authorization = "Basic " + btoa(clientId + ":" + clientSecret);
  } else {
    form.set("client_id", clientId);
  }
  const res = await fetchFn(metadata.token_endpoint, { method: "POST", headers, body: form.toString() });
  const data = res && typeof res.json === "function" ? await res.json().catch(() => null) : null;
  if (!res.ok || !data || !data.access_token) {
    const err = new Error("oauth_token_error " + (res && res.status) + ": " + String((data && (data.error || data.message)) || "no access_token"));
    err.code = "oauth_token_error";
    throw err;
  }
  return data;
}

export async function registerDynamicClient({ metadata, redirectUris, clientName = "Freelancer Ledger", fetchFn }) {
  if (!metadata || !metadata.registration_endpoint) {
    const e = new Error("dcr_unsupported: authorization server does not advertise registration_endpoint");
    e.code = "dcr_unsupported";
    throw e;
  }
  validateBridgeUrl(metadata.registration_endpoint);
  const res = await fetchFn(metadata.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  const data = res && typeof res.json === "function" ? await res.json().catch(() => null) : null;
  if (!res.ok || !data || !data.client_id) throw new Error("dcr_failed: HTTP " + (res && res.status));
  return { clientId: data.client_id, clientSecret: data.client_secret || null, registration: data };
}

export async function exchangeAuthorizationCode({ metadata, clientId, clientSecret = null, code, codeVerifier, redirectUri, resource, fetchFn }) {
  return postTokenRequest(metadata, {
    grant_type: "authorization_code",
    code, redirect_uri: redirectUri, resource, code_verifier: codeVerifier,
  }, { clientId, clientSecret, fetchFn });
}

export async function refreshAccessToken({ metadata, clientId, clientSecret = null, refreshToken, resource, fetchFn }) {
  return postTokenRequest(metadata, {
    grant_type: "refresh_token",
    refresh_token: refreshToken, resource,
  }, { clientId, clientSecret, fetchFn });
}

/**
 * Token refresher for the gateway: reads the vault-stored OAuth JSON
 * for a bridge, returns the cached access token when fresh, otherwise
 * refreshes, rotates the stored credential, and repoints the bridge.
 * Returns null when no usable token exists (gateway then calls the
 * bridge unauthenticated and the server answers 401 visibly).
 */
export function createOAuthTokenRefresher({ vault, store, fetchFn, now = () => Date.now() }) {
  return async function refreshForBridge(bridge) {
    if (!bridge.credentialId || !vault) return null;
    let plain;
    try { plain = await vault.getPlaintext(bridge.credentialId, OAUTH_TOKEN_OWNER_KIND, bridge.id); }
    catch { return null; }
    let tokens;
    try { tokens = JSON.parse(plain); } catch { return null; }
    if (!tokens.accessToken) return null;
    if (tokens.expiresAt && Date.parse(tokens.expiresAt) > now() + 60000) return tokens.accessToken;
    if (!tokens.refreshToken || !tokens.issuer) return tokens.accessToken;
    const metadata = await discoverAuthorizationServer(tokens.issuer, { fetchFn });
    const fresh = await refreshAccessToken({
      metadata, clientId: tokens.clientId, clientSecret: tokens.clientSecret || null,
      refreshToken: tokens.refreshToken, resource: tokens.resource, fetchFn,
    });
    const merged = {
      ...tokens,
      accessToken: fresh.access_token,
      refreshToken: fresh.refresh_token || tokens.refreshToken,
      expiresAt: fresh.expires_in ? new Date(now() + fresh.expires_in * 1000).toISOString() : null,
      scope: fresh.scope || tokens.scope || null,
    };
    const saved = await vault.put(OAUTH_TOKEN_OWNER_KIND, bridge.id, "oauth tokens", JSON.stringify(merged));
    try { await vault.remove(tokens.__credId || bridge.credentialId, OAUTH_TOKEN_OWNER_KIND, bridge.id); } catch { /* old row cleanup best-effort */ }
    if (store && typeof store.putBridge === "function") {
      try { await store.putBridge({ ...bridge, credentialId: saved.id }); } catch { /* caller still gets the token */ }
    }
    return merged.accessToken;
  };
}
