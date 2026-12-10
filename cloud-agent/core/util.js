// Small pure helpers shared by core modules.

export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableStringify).join(",") + "]";
  const keys = Object.keys(value).sort();
  return "{" + keys.map((k) => JSON.stringify(k) + ":" + stableStringify(value[k])).join(",") + "}";
}

export function clone(row) {
  return row == null ? row : JSON.parse(JSON.stringify(row));
}

export function newId(prefix) {
  // Test/local ids only; adapters may inject their own generator.
  return prefix + "_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10);
}

export function backoffMs(attempt, baseMs = 1000, capMs = 60000) {
  return Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
}
