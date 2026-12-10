// Egress guard for every gateway fetch (discovery, OAuth, tool calls).
// No outbound request leaves through this module without (1) strict URL
// validation and (2) a public-IP check of every resolved address.
// DNS and fetch are injected so tests run fully offline.
import { SsrfError } from "./contracts.js";

function parseIpv4(ip) {
  const parts = String(ip).split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d+$/.test(p) || Number(p) > 255)) return null;
  return parts.map(Number);
}
function isPublicIpv4(ip) {
  const p = parseIpv4(ip);
  if (!p) return false;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false; // link-local incl. cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false; // CGNAT
  if (a === 192 && b === 0) return false; // 192.0.0.0/24 (except protocol assignments we never need)
  if (a === 198 && (b === 18 || b === 19)) return false; // benchmarking
  if (a >= 224) return false; // multicast + reserved + broadcast
  return true;
}
function isPublicIpv6(ip) {
  const s = String(ip).toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (s === "::1" || s === "::") return false;
  if (s.startsWith("::ffff:")) { // IPv4-mapped: judge the mapped address
    const mapped = s.slice("::ffff:".length);
    return mapped.includes(".") ? isPublicIpv4(mapped) : false;
  }
  const first = parseInt(s.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return false; // multicast
  if (s.startsWith("2001:db8:") || s === "2001:db8::") return false; // documentation
  if (first < 0x2000) return false; // only global unicast 2000::/3 is public
  return true;
}
export function isPublicIp(ip) {
  return String(ip).includes(":") ? isPublicIpv6(ip) : isPublicIpv4(ip);
}

const BLOCKED_HOSTNAMES = new Set(["localhost", "metadata.google.internal"]);
function isBlockedHostname(hostname) {
  const h = String(hostname).toLowerCase().replace(/\.$/, "");
  if (BLOCKED_HOSTNAMES.has(h)) return true;
  if (h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan")) return true;
  return false;
}

export function validateBridgeUrl(urlString) {
  let url;
  try { url = new URL(String(urlString)); } catch { throw new SsrfError("invalid URL"); }
  if (url.protocol !== "https:") throw new SsrfError("only https bridge URLs are allowed");
  if (url.username || url.password) throw new SsrfError("URLs with embedded credentials are rejected");
  if (url.port && url.port !== "443") throw new SsrfError("non-default ports are rejected (443 only)");
  if (isBlockedHostname(url.hostname)) throw new SsrfError("blocked hostname: " + url.hostname);
  // IP literals are judged directly; hostnames go through the resolver.
  const literal = parseIpv4(url.hostname) || (url.hostname.includes(":") ? url.hostname : null);
  if (literal && !isPublicIp(url.hostname)) throw new SsrfError("bridge host is not a public address");
  return url;
}

/**
 * resolver(hostname) -> Promise<[{address, ttl?}]>
 * Rejects empty answers, any non-public address, and zero-TTL answers
 * (rebinding signal: refuse to race a resolver that changes its mind).
 */
export async function assertHostPublic(hostname, resolver) {
  if (parseIpv4(hostname) || hostname.includes(":")) {
    if (!isPublicIp(hostname)) throw new SsrfError("bridge host is not a public address");
    return [{ address: hostname }];
  }
  if (isBlockedHostname(hostname)) throw new SsrfError("blocked hostname: " + hostname);
  if (typeof resolver !== "function") throw new SsrfError("no DNS resolver configured");
  const answers = await resolver(hostname);
  if (!answers || answers.length === 0) throw new SsrfError("DNS returned no addresses");
  for (const a of answers) {
    if (a && a.ttl === 0) throw new SsrfError("zero-TTL DNS answer refused (rebinding risk)");
    if (!a || !isPublicIp(a.address)) throw new SsrfError("bridge resolves to a non-public address");
  }
  return answers;
}

/**
 * fetchGuarded(urlString, { resolver, fetchFn, headers, maxRedirects })
 * fetchFn(url, {headers, redirect:"manual"}) -> {status, headers:{get(name)}, text()}
 * Authorization is stripped whenever a redirect changes origin.
 */
export async function fetchGuarded(urlString, { resolver, fetchFn, headers = {}, maxRedirects = 3, method = "GET", body = undefined } = {}) {
  if (typeof fetchFn !== "function") throw new SsrfError("no fetch function configured");
  let current = validateBridgeUrl(urlString);
  let currentHeaders = { ...headers };
  let currentMethod = method;
  let currentBody = body;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertHostPublic(current.hostname, resolver);
    const init = { headers: currentHeaders, redirect: "manual", method: currentMethod };
    if (currentBody !== undefined) init.body = currentBody;
    const res = await fetchFn(current.toString(), init);
    const status = res.status;
    const isRedirect = status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
    if (!isRedirect) return res;
    if (hop === maxRedirects) throw new SsrfError("too many redirects");
    const location = res.headers && typeof res.headers.get === "function" ? res.headers.get("location") : null;
    if (!location) return res;
    const next = validateBridgeUrl(new URL(location, current).toString());
    if (next.origin !== current.origin) {
      const { authorization: _a, Authorization: _A, ...rest } = currentHeaders;
      currentHeaders = rest;
    }
    if (status === 303 || ((status === 301 || status === 302) && currentMethod !== "GET" && currentMethod !== "HEAD")) {
      currentMethod = "GET";
      currentBody = undefined;
      for (const k of Object.keys(currentHeaders)) {
        if (/^content-(type|length)$/i.test(k)) delete currentHeaders[k];
      }
    }
    current = next;
  }
  throw new SsrfError("too many redirects");
}
