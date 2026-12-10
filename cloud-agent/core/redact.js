// Secret redaction for logs, audit rows, tool results, and model context.
// Deliberately conservative: strip known secret values first, then
// well-known credential shapes, then authorization headers.

const PATTERNS = [
  /authorization\s*:\s*\S+(?:\s+\S+)?/gi,
  /bearer\s+[A-Za-z0-9._~+\/-]+=* /gi,
  /bearer\s+[A-Za-z0-9._~+\/-]+/gi,
  /(?:sk-ant-|sk-|cfat_|sbp_|sb_secret_|ghp_|AKIA)[A-Za-z0-9_\-]{8,}/g,
  /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|token|secret)\s*[:=]\s*\S+/gi,
];

export function redactSecrets(text, secrets = []) {
  let out = String(text == null ? "" : text);
  for (const s of secrets) {
    if (s && String(s).length >= 4) out = out.split(String(s)).join("[REDACTED]");
  }
  for (const re of PATTERNS) out = out.replace(re, "[REDACTED]");
  return out;
}

export function redactValue(value, secrets = [], depth = 0) {
  if (depth > 6) return "[TRUNCATED]";
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, secrets, depth + 1));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = /token|secret|password|authorization|api[_-]?key/i.test(k)
        ? "[REDACTED]"
        : redactValue(v, secrets, depth + 1);
    }
    return out;
  }
  return value;
}
