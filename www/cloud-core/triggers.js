// Trigger & Event Automation core (Phase 8).
//
// One Event Bus + one Trigger Service on top of the existing Workflow
// Engine and TaskService — no second execution engine. Every accepted
// trigger firing becomes (a) a persisted Event with an idempotency
// key, scoped to exactly one user, and (b) a TaskService task of type
// "workflow.execute" that dispatch creates the engine execution from.
// Sensitive triggers pause behind a Policy Engine approval bound to
// the exact payload hash; the approval row and the parked route task
// are the only state involved. Background execution on Android is
// NOT promised: local triggers only fire while the app process runs
// (or when the user opens the app and ticks the scheduler) — the UI
// tick is an explicit user/foreground action, never a daemon claim.

import { NotFoundError } from "./contracts.js";
import { clone, newId, stableStringify } from "./util.js";
import { appendAudit } from "./tasks.js";
import { redactSecrets, redactValue } from "./redact.js";
import { validateBridgeUrl } from "./ssrf.js";

export const EVENT_TYPES = [
  "trigger.webhook.received", "trigger.schedule.due",
  "trigger.poll.changed", "trigger.manual.fired",
  "workflow.completed", "workflow.failed",
  "network.online", "network.offline",
  "app.foreground", "data.changed",
];

export class TriggerError extends Error {
  constructor(code, message) { super(message); this.name = "TriggerError"; this.code = code; }
}

/* ------------------------------------------------------------------ */
/* Cron + timezone                                                      */
/* ------------------------------------------------------------------ */
const MONTH_NAMES = { JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6, JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12 };
const DOW_NAMES = { SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6 };

function cronField(raw, min, max, names, label) {
  const out = new Set();
  for (const part of String(raw).split(",")) {
    if (!part) throw new TriggerError("invalid_cron", "cron " + label + ": empty list item");
    const m = /^(\*|[A-Za-z]+|\d+)(?:-([A-Za-z]+|\d+))?(?:\/(\d+))?$/.exec(part.trim());
    if (!m) throw new TriggerError("invalid_cron", "cron " + label + ": cannot parse '" + part + "'");
    const val = (s) => {
      if (names && names[String(s).toUpperCase()] != null) return names[String(s).toUpperCase()];
      if (!/^\d+$/.test(s)) throw new TriggerError("invalid_cron", "cron " + label + ": bad value '" + s + "'");
      return Number(s);
    };
    const step = m[3] ? Number(m[3]) : 1;
    if (!Number.isInteger(step) || step < 1) throw new TriggerError("invalid_cron", "cron " + label + ": bad step");
    let lo = min, hi = max;
    if (m[1] !== "*") {
      lo = val(m[1]);
      hi = m[2] != null ? val(m[2]) : lo;
    } else if (m[2] != null) {
      throw new TriggerError("invalid_cron", "cron " + label + ": range needs a start");
    }
    if (lo < min || hi > max || lo > hi) throw new TriggerError("invalid_cron", "cron " + label + ": out of range " + min + "-" + max);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCronExpression(expression) {
  const parts = String(expression || "").trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 5) throw new TriggerError("invalid_cron", "cron needs 5 fields: minute hour day-of-month month day-of-week");
  const parsed = {
    minute: cronField(parts[0], 0, 59, null, "minute"),
    hour: cronField(parts[1], 0, 23, null, "hour"),
    dom: cronField(parts[2], 1, 31, null, "day-of-month"),
    month: cronField(parts[3], 1, 12, MONTH_NAMES, "month"),
    dow: cronField(parts[4], 0, 7, DOW_NAMES, "day-of-week"),
  };
  parsed.domRestricted = parts[2] !== "*";
  parsed.dowRestricted = parts[4] !== "*";
  // Normalize Sunday 7 -> 0.
  if (parsed.dow.has(7)) { parsed.dow.delete(7); parsed.dow.add(0); }
  return parsed;
}

const dtfCache = new Map();
function zoneFormatter(timezone) {
  let f = dtfCache.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    dtfCache.set(timezone, f);
  }
  return f;
}
function zonedParts(ms, timezone) {
  const parts = {};
  for (const p of zoneFormatter(timezone).formatToParts(new Date(ms))) parts[p.type] = p.value;
  return {
    year: Number(parts.year), month: Number(parts.month), day: Number(parts.day),
    hour: Number(parts.hour) % 24, minute: Number(parts.minute), second: Number(parts.second),
  };
}
// UTC instant whose zoned wall time equals the given components.
// Iterative refinement handles DST gaps by landing on the next valid
// wall time (nonexistent local times shift forward past the gap).
function wallToUtcMs({ year, month, day, hour, minute }, timezone) {
  const want = Date.UTC(year, month - 1, day, hour, minute, 0);
  let guess = want;
  for (let i = 0; i < 5; i++) {
    const p = zonedParts(guess, timezone);
    const got = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
    const delta = want - got;
    if (delta === 0) return guess;
    guess += delta;
  }
  // Nonexistent wall time (spring-forward gap) or ambiguous fall-back:
  // return the next instant whose wall time is >= the requested one.
  // Fall-back second occurrence intentionally maps to the FIRST hit:
  // the refinement above converges there for ambiguous times.
  for (let step = 0; step < 180; step++) {
    const p = zonedParts(guess, timezone);
    const got = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
    if (got >= want) return guess;
    guess += 60000;
  }
  return guess;
}
function assertTimezone(timezone) {
  if (!timezone || typeof timezone !== "string") throw new TriggerError("invalid_config", "timezone is required");
  try { zoneFormatter(timezone); }
  catch { throw new TriggerError("invalid_config", "unknown timezone: " + timezone); }
}
function dateAddDays(year, month, day, n) {
  const d = new Date(Date.UTC(year, month - 1, day + n));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}
function daysInMonth(year, month) { return new Date(Date.UTC(year, month, 0)).getUTCDate(); }

export function computeNextScheduleRun(config, afterIso) {
  const afterMs = Date.parse(afterIso);
  if (!Number.isFinite(afterMs)) throw new TriggerError("invalid_config", "afterIso is not a valid timestamp");
  const kind = (config && config.kind) || "cron";
  if (kind === "once") {
    const at = Date.parse(config.at || "");
    return Number.isFinite(at) && at > afterMs ? new Date(at).toISOString() : null;
  }
  if (kind === "interval") {
    const intervalMs = Number(config.intervalMs);
    const anchor = Date.parse(config.anchorAt || afterIso);
    if (!Number.isInteger(intervalMs) || intervalMs < 1000) throw new TriggerError("invalid_config", "intervalMs must be an integer >= 1000");
    if (!Number.isFinite(anchor)) throw new TriggerError("invalid_config", "anchorAt is not a valid timestamp");
    if (anchor > afterMs) return new Date(anchor).toISOString();
    // config.fromIso (first-fire floor): when a trigger is first armed with
    // an anchor in the past, the latest slot <= now is due immediately.
    if (config.fireLatestPast) {
      const steps = Math.floor((afterMs - anchor) / intervalMs);
      return new Date(anchor + steps * intervalMs).toISOString();
    }
    const steps = Math.floor((afterMs - anchor) / intervalMs) + 1;
    return new Date(anchor + steps * intervalMs).toISOString();
  }
  const timezone = config.timezone || "UTC";
  assertTimezone(timezone);
  const timeRe = /^([01]\d|2[0-3]):([0-5]\d)$/;
  if (kind === "daily" || kind === "weekly" || kind === "monthly") {
    const m = timeRe.exec(String(config.time || ""));
    if (!m) throw new TriggerError("invalid_config", kind + " schedule needs time HH:MM");
    const hour = Number(m[1]), minute = Number(m[2]);
    const start = zonedParts(afterMs, timezone);
    let date = { year: start.year, month: start.month, day: start.day };
    for (let i = 0; i < 800; i++) {
      if (kind === "monthly") {
        const wanted = Number(config.dayOfMonth);
        if (!Number.isInteger(wanted) || wanted < 1 || wanted > 31) throw new TriggerError("invalid_config", "monthly needs dayOfMonth 1..31");
        if (i === 0 && date.day > wanted) {
          date = { year: date.month === 12 ? date.year + 1 : date.year, month: date.month === 12 ? 1 : date.month + 1, day: 1 };
        }
        if (date.day === 1 && i > 0) { /* continue below */ }
        if (date.day <= wanted && wanted <= daysInMonth(date.year, date.month)) {
          const cand = wallToUtcMs({ ...date, day: wanted, hour, minute }, timezone);
          if (cand > afterMs) return new Date(cand).toISOString();
        }
        date = { year: date.month === 12 ? date.year + 1 : date.year, month: date.month === 12 ? 1 : date.month + 1, day: 1 };
        continue;
      }
      let matches = true;
      if (kind === "weekly") {
        const weekday = Number(config.weekday);
        if (!Number.isInteger(weekday) || weekday < 0 || weekday > 6) throw new TriggerError("invalid_config", "weekly needs weekday 0..6 (0=Sunday)");
        const dow = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
        matches = dow === weekday;
      }
      if (matches) {
        const cand = wallToUtcMs({ ...date, hour, minute }, timezone);
        if (cand > afterMs) return new Date(cand).toISOString();
      }
      date = dateAddDays(date.year, date.month, date.day, 1);
    }
    return null;
  }
  if (kind === "cron") {
    const cron = parseCronExpression(config.expression);
    const start = zonedParts(afterMs, timezone);
    let date = { year: start.year, month: start.month, day: start.day };
    const hours = [...cron.hour].sort((a, b) => a - b);
    const minutes = [...cron.minute].sort((a, b) => a - b);
    for (let d = 0; d < 370; d++) {
      if (cron.month.has(date.month)) {
        const dow = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
        const domMatch = cron.dom.has(date.day);
        const dowMatch = cron.dow.has(dow);
        let dayMatch;
        if (cron.domRestricted && cron.dowRestricted) dayMatch = domMatch || dowMatch; // Vixie cron OR rule
        else if (cron.domRestricted) dayMatch = domMatch;
        else if (cron.dowRestricted) dayMatch = dowMatch;
        else dayMatch = true;
        if (dayMatch) {
          for (const h of hours) {
            for (const mi of minutes) {
              if (d === 0 && h === start.hour && mi <= start.minute) continue;
              const cand = wallToUtcMs({ ...date, hour: h, minute: mi }, timezone);
              if (cand > afterMs) return new Date(cand).toISOString();
            }
          }
        }
      }
      date = dateAddDays(date.year, date.month, date.day, 1);
    }
    return null;
  }
  throw new TriggerError("invalid_config", "unknown schedule kind: " + kind);
}

/* ------------------------------------------------------------------ */
/* Payload schema + filters                                             */
/* ------------------------------------------------------------------ */
function typeOf(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}
export function validatePayloadAgainstSchema(payload, schema) {
  const errors = [];
  const walk = (value, sch, path) => {
    if (!sch || typeof sch !== "object") return;
    if (sch.type) {
      const ok = sch.type === "integer"
        ? Number.isInteger(value)
        : sch.type === "number" ? typeof value === "number" && Number.isFinite(value)
        : sch.type === "object" ? !!value && typeof value === "object" && !Array.isArray(value)
        : sch.type === "array" ? Array.isArray(value)
        : typeOf(value) === sch.type;
      if (!ok) { errors.push(path + " must be " + sch.type); return; }
    }
    if (Array.isArray(sch.enum) && !sch.enum.includes(value)) errors.push(path + " is not an allowed value");
    if (sch.type === "object" && value && typeof value === "object") {
      for (const req of sch.required || []) {
        if (value[req] === undefined) errors.push(path + "." + req + " is required");
      }
      const props = sch.properties || {};
      for (const [k, sub] of Object.entries(props)) {
        if (value[k] !== undefined) walk(value[k], sub, path + "." + k);
      }
      if (sch.additionalProperties === false) {
        for (const k of Object.keys(value)) if (!(k in props)) errors.push(path + "." + k + " is not allowed");
      }
    }
    if (sch.type === "array" && Array.isArray(value) && sch.items) {
      value.forEach((v, i) => walk(v, sch.items, path + "[" + i + "]"));
    }
  };
  walk(payload, schema, "$");
  return errors;
}

export function matchesEventTypePattern(pattern, type) {
  const p = String(pattern || ""), t = String(type || "");
  if (p === "*" || p === t) return true;
  if (p.endsWith(".*")) return t.startsWith(p.slice(0, -1));
  return false;
}
function payloadField(payload, fieldPath) {
  let cur = payload;
  for (const seg of String(fieldPath).split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = cur[seg];
  }
  return cur;
}
export function matchesEventFilter(filter, payload) {
  if (!filter) return true;
  for (const [field, expected] of Object.entries(filter.equals || {})) {
    if (payloadField(payload, field) !== expected) return false;
  }
  for (const field of filter.exists || []) {
    if (payloadField(payload, field) === undefined) return false;
  }
  for (const [field, allowed] of Object.entries(filter.in || {})) {
    if (!Array.isArray(allowed) || !allowed.includes(payloadField(payload, field))) return false;
  }
  for (const [field, pattern] of Object.entries(filter.pattern || {})) {
    const v = payloadField(payload, field);
    if (typeof v !== "string" || !matchesEventTypePattern(pattern, v)) return false;
  }
  return true;
}

function isPlainObject(v) { return !!v && typeof v === "object" && !Array.isArray(v); }
async function auditSafe(store, entry, now, secrets) {
  try { await appendAudit(store, entry, { now, secrets }); } catch { /* audit must never break routing */ }
}

/* ------------------------------------------------------------------ */
/* Event Bus                                                            */
/* ------------------------------------------------------------------ */
export function createEventBus({ store, taskService = null, hashFn = null, now = () => new Date().toISOString() } = {}) {
  if (!store) throw new Error("event bus requires a store");
  const types = new Map(EVENT_TYPES.map((t) => [t, { schema: null }]));
  let router = null;
  const bus = {
    registerType(type, { schema = null } = {}) {
      if (!type || typeof type !== "string") throw new TriggerError("invalid_event", "event type is required");
      types.set(type, { schema });
      return bus;
    },
    hasType(type) { return types.has(type); },
    listTypes() { return [...types.keys()]; },
    setRouter(fn) { router = fn; },
    async publish(input = {}) {
      const userId = input.userId;
      const type = typeof input.type === "string" ? input.type.trim() : "";
      if (!userId || !type) throw new TriggerError("invalid_event", "publish requires userId and type");
      const payload = isPlainObject(input.payload) ? input.payload : (input.payload == null ? {} : input.payload);
      const meta = types.get(type);
      if (meta && meta.schema) {
        const errors = validatePayloadAgainstSchema(payload, meta.schema);
        if (errors.length) {
          const e = new TriggerError("invalid_event", "event payload failed schema: " + errors.join("; "));
          e.errors = errors;
          throw e;
        }
      }
      const occurredAt = input.occurredAt || now();
      const receivedAt = now();
      const late = input.occurredAt ? (Date.parse(receivedAt) - Date.parse(occurredAt) > 5 * 60 * 1000) : false;
      const idempotencyKey = input.idempotencyKey || null;
      if (idempotencyKey) {
        const existing = (await store.listEvents({ userId, limit: 1000 })).find((e) => e.idempotencyKey === idempotencyKey);
        if (existing) return { duplicate: true, event: existing, status: existing.status, routeTaskIds: existing.routeTaskIds || [] };
      }
      const event = {
        id: newId("evt"), userId, type,
        source: input.source || "local",
        idempotencyKey,
        occurredAt, receivedAt,
        late: !!late,
        status: "received",
        payload: clone(payload),
        triggerIds: [], routeTaskIds: [],
        attempts: 0, error: null,
        version: 1, createdAt: receivedAt, updatedAt: receivedAt,
      };
      await store.insertEvent(event);
      await auditSafe(store, { actor: "system", action: "event.published", detail: { eventId: event.id, type, late: event.late } }, now);
      if (!router) return { duplicate: false, event, status: "unrouted", routeTaskIds: [] };
      event.attempts = 1;
      try {
        const routed = await router(event);
        event.routeTaskIds = (routed && routed.routeTaskIds) || [];
        event.triggerIds = (routed && routed.triggerIds) || [];
        event.status = event.routeTaskIds.length ? "routed" : "unrouted";
        event.error = null;
      } catch (e) {
        event.status = "failed";
        event.error = redactSecrets(String((e && e.message) || e), []);
      }
      event.updatedAt = now();
      const saved = await store.updateEvent(event.id, {
        status: event.status, attempts: event.attempts, error: event.error,
        routeTaskIds: event.routeTaskIds, triggerIds: event.triggerIds, updatedAt: event.updatedAt,
      });
      return { duplicate: false, event: saved || event, status: event.status, routeTaskIds: event.routeTaskIds };
    },
    async retryFailed(eventId) {
      const event = await store.getEvent(eventId);
      if (!event) throw new NotFoundError("event not found");
      if (event.status !== "failed") return event;
      if (!router) throw new TriggerError("no_router", "event bus has no router configured");
      event.attempts = (event.attempts || 0) + 1;
      try {
        const routed = await router(event);
        event.routeTaskIds = (routed && routed.routeTaskIds) || [];
        event.triggerIds = (routed && routed.triggerIds) || [];
        event.status = event.routeTaskIds.length ? "routed" : "unrouted";
        event.error = null;
      } catch (e) {
        event.status = "failed";
        event.error = redactSecrets(String((e && e.message) || e), []);
      }
      event.updatedAt = now();
      return store.updateEvent(event.id, {
        status: event.status, attempts: event.attempts, error: event.error,
        routeTaskIds: event.routeTaskIds, triggerIds: event.triggerIds, updatedAt: event.updatedAt,
      });
    },
    async listHistory({ userId, type, limit = 100 } = {}) {
      const rows = await store.listEvents({ userId, type, limit: 1000 });
      return rows.slice(-limit).reverse().map((e) => ({
        id: e.id, userId: e.userId, type: e.type, source: e.source,
        idempotencyKey: e.idempotencyKey, occurredAt: e.occurredAt, receivedAt: e.receivedAt,
        late: !!e.late, status: e.status, triggerIds: e.triggerIds || [], routeTaskIds: e.routeTaskIds || [],
        attempts: e.attempts || 0, error: e.error ? redactSecrets(String(e.error), []) : null,
        createdAt: e.createdAt, updatedAt: e.updatedAt,
      }));
    },
  };
  return bus;
}

/* ------------------------------------------------------------------ */
/* Trigger registry (types)                                             */
/* ------------------------------------------------------------------ */
export const BUILTIN_TRIGGER_TYPES = {
  "trigger.webhook": { type: "webhook", nodeType: "trigger.webhook", eventType: "trigger.webhook.received", description: "HMAC-signed webhook ingress" },
  "trigger.schedule": { type: "schedule", nodeType: "trigger.schedule", eventType: "trigger.schedule.due", description: "Cron/once/interval schedule" },
  "trigger.poll": { type: "poll", nodeType: "trigger.poll", eventType: "trigger.poll.changed", description: "Checkpointed polling source" },
  "trigger.event": { type: "event", nodeType: "trigger.event", eventType: null, description: "Internal event subscription (config.eventType)" },
  "trigger.manual": { type: "manual", nodeType: "trigger.manual", eventType: "trigger.manual.fired", description: "User-fired trigger" },
};
export const TRIGGER_TYPES = ["webhook", "schedule", "poll", "event", "manual"];

const DEFAULT_LIMITS = {
  maxTriggersPerUser: 100,
  maxPollTriggersPerUser: 20,
  minPollIntervalMs: 5000,
  maxConcurrentExecutionsPerWorkflow: 1,
  maxChainDepth: 3,
  webhookRateLimit: { maxRequests: 60, windowMs: 60000 },
  maxPollItemsPerRun: 100,
};

/* ------------------------------------------------------------------ */
/* Trigger service                                                      */
/* ------------------------------------------------------------------ */
export function createTriggerService(deps = {}) {
  const {
    store, vault = null, policy = null, eventBus, taskService, engine = null,
    nodeRegistry = null, pollTransportFactory = null, hmacSha256Hex = null,
    credentialGateway = null,
    randomTokenFn = null, resolver = null, allowPrivateHostsForTest = false,
    now = () => new Date().toISOString(),
  } = deps;
  if (!store || !eventBus || !taskService) throw new Error("trigger service requires store, eventBus and taskService");
  const limits = { ...DEFAULT_LIMITS, ...(deps.limits || {}) };
  const triggerTypes = new Map(Object.values(BUILTIN_TRIGGER_TYPES).map((d) => [d.type, { ...d }]));
  const byNodeType = new Map(Object.values(BUILTIN_TRIGGER_TYPES).map((d) => [d.nodeType, d.type]));

  function makeToken() {
    if (randomTokenFn) return randomTokenFn();
    const buf = new Uint8Array(18);
    (globalThis.crypto || { getRandomValues: (b) => b }).getRandomValues(buf);
    let s = "";
    for (const b of buf) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function publicTrigger(rec) {
    if (!rec) return null;
    const { webhookSecretRef, ...rest } = rec;
    return {
      ...rest,
      webhookPath: rec.webhookSlug ? "/triggers/webhook/" + rec.webhookSlug : null,
      secretRef: rec.webhookSecretRef || null,
    };
  }

  async function audit(action, detail, actor = "system", secrets = []) {
    await auditSafe(store, { actor, action, detail }, now, secrets);
  }

  function validateConfig(type, config) {
    const cfg = config || {};
    if (type === "schedule") {
      // Throws TriggerError on invalid cron/timezone; computes nothing.
      computeNextScheduleRun({ ...cfg, kind: cfg.kind || "cron" }, now());
      if (cfg.missed && !["skip", "run_once"].includes(cfg.missed)) {
        throw new TriggerError("invalid_config", "missed must be skip|run_once");
      }
    }
    if (type === "poll") {
      const intervalMs = Number(cfg.intervalMs);
      if (!Number.isInteger(intervalMs) || intervalMs < limits.minPollIntervalMs) {
        throw new TriggerError("invalid_config", "poll intervalMs must be >= " + limits.minPollIntervalMs);
      }
      if (!cfg.feedId && !cfg.url) throw new TriggerError("invalid_config", "poll needs feedId or url");
      if (cfg.url && !allowPrivateHostsForTest) validateBridgeUrl(cfg.url); // SsrfError propagates
      if (cfg.payloadSchema) {
        const errs = validatePayloadAgainstSchema({}, cfg.payloadSchema);
        if (!isPlainObject(cfg.payloadSchema)) throw new TriggerError("invalid_config", "payloadSchema must be an object");
        void errs;
      }
    }
    if (type === "event") {
      if (!cfg.eventType || typeof cfg.eventType !== "string") throw new TriggerError("invalid_config", "event trigger needs config.eventType");
    }
    if (type === "webhook" && cfg.payloadSchema && !isPlainObject(cfg.payloadSchema)) {
      throw new TriggerError("invalid_config", "payloadSchema must be an object");
    }
    return cfg;
  }

  async function createTrigger(input = {}) {
    const userId = input.userId;
    const type = input.type;
    const workflowId = input.workflowId;
    if (!userId || !type || !workflowId) throw new TriggerError("invalid_trigger", "createTrigger requires userId, type and workflowId");
    if (!triggerTypes.has(type) && !String(type).startsWith("trigger.")) {
      // Custom types are registered via registerTriggerType (plugin path).
      throw new TriggerError("unknown_trigger_type", "unknown trigger type: " + type);
    }
    validateConfig(type, input.config || {});
    const mine = await store.listTriggers({ userId });
    const cap = type === "poll" ? limits.maxPollTriggersPerUser : limits.maxTriggersPerUser;
    const countOfType = type === "poll" ? mine.filter((t) => t.type === "poll").length : mine.length;
    if (countOfType >= cap) {
      throw new TriggerError("resource_limit", "trigger limit reached for user (" + cap + ")");
    }
    const retryPolicy = input.retryPolicy || { maxAttempts: 3 };
    const rec = {
      id: newId("trig"), userId, type, name: input.name || type,
      workflowId, nodeId: input.nodeId || null,
      enabled: input.enabled !== false,
      config: clone(input.config || {}),
      filter: clone(input.filter || {}),
      riskClass: input.riskClass || "read",
      retryPolicy: clone(retryPolicy),
      state: {},
      webhookSlug: null, webhookSecretRef: null,
      version: 1, createdAt: now(), updatedAt: now(),
    };
    if (type === "schedule") {
      rec.state.nextRunAt = computeNextScheduleRun(rec.config, now());
      rec.state.lastRunAt = null;
      rec.state.lastError = null;
    }
    if (type === "poll") {
      rec.state.cursor = null;
      rec.state.seenItemHashes = [];
      rec.state.nextPollAt = now();
      rec.state.lastPollAt = null;
      rec.state.consecutiveFailures = 0;
      rec.state.lastError = null;
    }
    if (type === "webhook") {
      if (!vault) throw new TriggerError("vault_required", "webhook triggers require a vault for their secret");
      rec.webhookSlug = makeToken();
      const secret = input.secret || makeToken();
      const cred = await vault.put("trigger", rec.id, "webhook secret", secret);
      rec.webhookSecretRef = cred.id;
    }
    const saved = await store.putTrigger(rec);
    await audit("trigger.created", { triggerId: rec.id, type, workflowId }, "user");
    return publicTrigger(saved);
  }

  async function getOwned(id, userId) {
    const rec = await store.getTrigger(id);
    if (!rec || rec.userId !== userId) return null;
    return rec;
  }
  async function getTrigger(id, { userId } = {}) {
    const rec = await getOwned(id, userId);
    return rec ? publicTrigger(rec) : null;
  }
  async function listTriggers({ userId, type, workflowId } = {}) {
    const rows = await store.listTriggers({ userId, type, workflowId });
    return rows.map(publicTrigger);
  }

  async function updateTrigger(id, patch = {}) {
    const rec = await getOwned(id, patch.userId);
    if (!rec) throw new NotFoundError("trigger not found");
    const next = { ...rec };
    if (patch.config !== undefined) {
      validateConfig(rec.type, patch.config);
      next.config = clone(patch.config);
    }
    if (patch.filter !== undefined) next.filter = clone(patch.filter || {});
    if (patch.name !== undefined) next.name = patch.name;
    if (patch.retryPolicy !== undefined) next.retryPolicy = clone(patch.retryPolicy);
    if (patch.riskClass !== undefined) next.riskClass = patch.riskClass;
    if (rec.type === "schedule" && patch.config !== undefined) {
      next.state = { ...rec.state, nextRunAt: computeNextScheduleRun(next.config, now()) };
    }
    next.version = (rec.version || 1) + 1;
    next.updatedAt = now();
    const saved = await store.putTrigger(next);
    await audit("trigger.updated", { triggerId: id }, "user");
    return publicTrigger(saved);
  }

  async function setEnabled(id, enabled, { userId } = {}) {
    const rec = await getOwned(id, userId);
    if (!rec) throw new NotFoundError("trigger not found");
    const next = { ...rec, enabled: !!enabled, updatedAt: now(), version: (rec.version || 1) + 1 };
    if (enabled && rec.type === "schedule") {
      // Re-arm from now so missed slots while disabled are skipped.
      next.state = { ...rec.state, nextRunAt: computeNextScheduleRun(rec.config, now()) };
    }
    const saved = await store.putTrigger(next);
    await audit(enabled ? "trigger.enabled" : "trigger.disabled", { triggerId: id }, "user");
    return publicTrigger(saved);
  }

  async function deleteTrigger(id, { userId } = {}) {
    const rec = await getOwned(id, userId);
    if (!rec) throw new NotFoundError("trigger not found");
    if (rec.webhookSecretRef && vault) {
      try { await vault.remove(rec.webhookSecretRef, "trigger", rec.id); } catch { /* store cascade also enforces */ }
    }
    await store.deleteTrigger(id);
    await audit("trigger.deleted", { triggerId: id }, "user");
    return { ok: true, triggerId: id };
  }

  function registerTriggerType(def) {
    if (!def || !def.type || !def.nodeType) throw new TriggerError("invalid_trigger_type", "registerTriggerType needs type + nodeType");
    triggerTypes.set(def.type, { ...def });
    byNodeType.set(def.nodeType, def.type);
    if (nodeRegistry && !nodeRegistry.has(def.nodeType)) {
      nodeRegistry.register(def.nodeType, {
        description: def.description || "", riskClass: "read", ports: ["main"],
        isTrigger: true, parameters: def.parameters || {},
        handler: async ({ item }) => ({ item, port: "main" }),
      });
    }
    return def.type;
  }
  function listTriggerTypes() { return [...triggerTypes.values()]; }

  async function syncFromWorkflow(workflowId, { userId } = {}) {
    const head = await store.getWorkflow(workflowId);
    if (!head) throw new NotFoundError("workflow not found");
    const version = await store.getWorkflowVersion(workflowId, head.headVersionId);
    if (!version) throw new NotFoundError("workflow version not found");
    const triggersInGraph = (version.graph.nodes || []).filter((n) => byNodeType.has(n.type) || String(n.type || "").startsWith("trigger."));
    const out = [];
    for (const node of triggersInGraph) {
      const type = byNodeType.get(node.type) || node.type.replace(/^trigger\./, "");
      const config = configFromNodeParams(node.type, node.parameters || {});
      const existing = (await store.listTriggers({ userId, workflowId })).find((t) => t.nodeId === node.id && t.type === type);
      if (existing) {
        out.push(await updateTrigger(existing.id, { userId, config }));
      } else {
        out.push(await createTrigger({ userId, type, name: type, workflowId, nodeId: node.id, config }));
      }
    }
    return out;
  }

  function enqueueRouteTask({ event, trigger, payload, riskClass, triggerType }) {
    return taskService.enqueue({
      userId: event.userId,
      type: "workflow.execute",
      payload: {
        workflowId: trigger.workflowId,
        eventId: event.id,
        triggerId: trigger.id,
        triggerInput: clone(payload),
        triggerKind: triggerType,
        riskClass: riskClass || trigger.riskClass || "read",
        chainDepth: (event.depth || 0),
      },
      idempotencyKey: "event:" + event.id + ":trig:" + trigger.id,
      maxAttempts: (trigger.retryPolicy && trigger.retryPolicy.maxAttempts) || 3,
    });
  }

  async function routeEvent(event) {
    const definitionType = BUILTIN_TRIGGER_TYPES_INV[event.type];
    const candidates = await store.listTriggers({ userId: event.userId });
    const routeTaskIds = [];
    const triggerIds = [];
    for (const trig of candidates) {
      if (!trig.enabled) continue;
      const matches = matchesTrigger(trig, event, definitionType);
      if (!matches) continue;
      if (!matchesEventFilter(trig.filter, event.payload || {})) continue;
      const { task } = await enqueueRouteTask({ event, trigger: trig, payload: event.payload || {}, triggerType: trig.type });
      void task;
      routeTaskIds.push(task.id);
      triggerIds.push(trig.id);
      await audit("trigger.routed", { triggerId: trig.id, eventId: event.id, taskId: task.id }, "system");
    }
    return { routeTaskIds, triggerIds };
  }
  const BUILTIN_TRIGGER_TYPES_INV = {};
  for (const d of Object.values(BUILTIN_TRIGGER_TYPES)) if (d.eventType) BUILTIN_TRIGGER_TYPES_INV[d.eventType] = d.type;
  function matchesTrigger(trig, event, _definitionType) {
    const def = triggerTypes.get(trig.type);
    if (trig.type === "event") return matchesEventTypePattern((trig.config || {}).eventType, event.type);
    if (def && def.eventType) return def.eventType === event.type;
    if (trig.type === "manual") return event.type === "trigger.manual.fired";
    return false;
  }


  /* ---------------- webhook ---------------- */
  async function handleWebhook({ slug, rawBody, headers = {}, nowIso = null } = {}) {
    const trig = slug ? await store.getTriggerByWebhookSlug(slug) : null;
    if (!trig || !trig.enabled || trig.type !== "webhook") {
      return { status: 404, body: { error: "not_found" } };
    }
    const tsHeader = headers["x-webhook-timestamp"] || headers["X-Webhook-Timestamp"];
    const sigHeader = headers["x-webhook-signature"] || headers["X-Webhook-Signature"];
    const at = nowIso || now();
    const tsMs = Number(tsHeader) * 1000;
    if (!sigHeader || !Number.isFinite(tsMs) || Math.abs(Date.parse(at) - tsMs) > 5 * 60 * 1000) {
      await audit("trigger.webhook_rejected", { triggerId: trig.id, reason: "stale_timestamp" }, "webhook");
      return { status: 401, body: { error: "stale_timestamp" } };
    }
    if (!vault || !hmacSha256Hex) return { status: 500, body: { error: "webhook_not_configured" } };
    let secret = null;
    try { secret = credentialGateway ? await credentialGateway.useCredential(trig.webhookSecretRef, { ownerKind: "trigger", ownerId: trig.id, callerId: "webhook-verify", callerKind: "trigger" }) : await vault.getPlaintext(trig.webhookSecretRef, "trigger", trig.id); }
    catch { return { status: 401, body: { error: "invalid_signature" } }; }
    const expected = await hmacSha256Hex(secret, tsHeader + "." + rawBody);
    const provided = String(sigHeader).replace(/^sha256=/, "");
    let sigOk = provided.length === expected.length;
    if (sigOk) {
      let diff = 0;
      for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ provided.charCodeAt(i);
      sigOk = diff === 0;
    }
    if (!sigOk) {
      await audit("trigger.webhook_rejected", { triggerId: trig.id, reason: "invalid_signature" }, "webhook");
      return { status: 401, body: { error: "invalid_signature" } };
    }
    // Rate limit (per trigger, fixed window counted in state).
    const rl = (trig.config || {}).rateLimit || limits.webhookRateLimit;
    const windowStart = Math.floor(Date.parse(at) / rl.windowMs) * rl.windowMs;
    let state = { ...(trig.state || {}) };
    if (state.rateWindowStart !== windowStart) { state.rateWindowStart = windowStart; state.rateCount = 0; }
    state.rateCount = (state.rateCount || 0) + 1;
    const fresh = { ...trig, state, updatedAt: now(), version: (trig.version || 1) + 1 };
    await store.putTrigger(fresh);
    if (state.rateCount > rl.maxRequests) {
      await audit("trigger.webhook_rejected", { triggerId: trig.id, reason: "rate_limited" }, "webhook");
      return { status: 429, body: { error: "rate_limited" } };
    }
    let payload;
    try { payload = JSON.parse(rawBody); }
    catch { return { status: 400, body: { error: "invalid_json" } }; }
    const schema = (trig.config || {}).payloadSchema;
    if (schema) {
      const errors = validatePayloadAgainstSchema(payload, schema);
      if (errors.length) return { status: 400, body: { error: "invalid_payload", errors } };
    }
    const idem = headers["idempotency-key"] || headers["Idempotency-Key"] || null;
    const result = await eventBus.publish({
      userId: trig.userId, type: "trigger.webhook.received", source: "webhook",
      payload: isPlainObject(payload) ? payload : { value: payload },
      idempotencyKey: idem ? "webhook:" + trig.id + ":" + idem : null,
    });
    if (result.duplicate) {
      return { status: 200, body: { status: "duplicate", eventId: result.event.id } };
    }
    // The bus router may have also matched other triggers; ours is targeted
    // by event type, so ensure our own route task exists.
    let routeTaskIds = result.routeTaskIds || [];
    if (!routeTaskIds.length) {
      const { task } = await enqueueRouteTask({ event: result.event, trigger: trig, payload: result.event.payload, triggerType: "webhook" });
      routeTaskIds = [task.id];
    }
    return { status: 202, body: { status: "accepted", eventId: result.event.id, routeTaskIds } };
  }

  async function fireTrigger(id, { userId, payload = {} } = {}) {
    const rec = await getOwned(id, userId);
    if (!rec) throw new NotFoundError("trigger not found");
    if (!rec.enabled) throw new TriggerError("trigger_disabled", "trigger is disabled");
    if (rec.type !== "manual") throw new TriggerError("invalid_trigger", "fireTrigger is only for manual triggers");
    const result = await eventBus.publish({
      userId, type: "trigger.manual.fired", source: "user-action", payload: clone(payload || {}),
      idempotencyKey: "manual:" + rec.id + ":" + Date.parse(now()),
    });
    if (!(result.routeTaskIds || []).length) {
      const { task } = await enqueueRouteTask({ event: result.event, trigger: rec, payload: result.event.payload, triggerType: "manual" });
      result.routeTaskIds = [task.id];
    }
    return result;
  }

  /* ---------------- scheduler tick ---------------- */
  async function tick() {
    const at = now();
    const atMs = Date.parse(at);
    const scheduleEvents = [];
    const polls = [];
    const skipped = [];
    const all = await store.listTriggers({ limit: 1000 });
    for (const rec of all) {
      if (!rec.enabled) continue;
      if (rec.type === "schedule") {
        const next = rec.state && rec.state.nextRunAt;
        if (!next || Date.parse(next) > atMs) continue;
        const missed = (rec.config || {}).missed || "run_once";
        let fire = true;
        let fireSlot = next;
        if (atMs - Date.parse(next) > 3600000 && missed === "skip") {
          fire = false;
          skipped.push(rec.id);
        }
        let nextRunAt;
        try { nextRunAt = computeNextScheduleRun(rec.config, at); }
        catch { nextRunAt = null; }
        const state = { ...(rec.state || {}), nextRunAt, lastRunAt: fire ? next : (rec.state || {}).lastRunAt, missedRunAt: fire ? undefined : next };
        await store.putTrigger({ ...rec, state, updatedAt: at, version: (rec.version || 1) + 1 });
        if (fire) {
          const result = await eventBus.publish({
            userId: rec.userId, type: "trigger.schedule.due", source: "schedule",
            payload: { triggerId: rec.id, slotAt: fireSlot, workflowId: rec.workflowId },
            idempotencyKey: "sched:" + rec.id + ":" + fireSlot,
          });
          let routeTaskIds = result.routeTaskIds || [];
          if (!routeTaskIds.length && !result.duplicate) {
            const { task } = await enqueueRouteTask({ event: result.event, trigger: rec, payload: result.event.payload, triggerType: "schedule" });
            routeTaskIds = [task.id];
          }
          scheduleEvents.push({ triggerId: rec.id, eventId: result.event.id, routeTaskIds, duplicate: !!result.duplicate });
          await audit("trigger.schedule_fired", { triggerId: rec.id, slotAt: fireSlot }, "system");
        }
      } else if (rec.type === "poll") {
        const nextPollAt = (rec.state || {}).nextPollAt;
        if (nextPollAt && Date.parse(nextPollAt) <= atMs) {
          const res = await runPollRecord(rec, at);
          polls.push(res);
        }
      }
    }
    return { scheduleEvents, polls, skipped };
  }

  /* ---------------- polling ---------------- */
  async function runPoll(id, { userId, force = false } = {}) {
    const rec = await getOwned(id, userId);
    if (!rec) throw new NotFoundError("trigger not found");
    if (rec.type !== "poll") throw new TriggerError("invalid_trigger", "runPoll is only for poll triggers");
    return runPollRecord(rec, now(), { force });
  }

  async function runPollRecord(rec, atIso, { force = false } = {}) {
    const transport = pollTransportFactory ? pollTransportFactory(rec) : null;
    if (!transport || typeof transport.poll !== "function") {
      const state = { ...rec.state, lastError: "poll transport unavailable", consecutiveFailures: ((rec.state || {}).consecutiveFailures || 0) + 1 };
      state.nextPollAt = new Date(Date.parse(atIso) + backoffDelay(state.consecutiveFailures, rec.config.intervalMs)).toISOString();
      await store.putTrigger({ ...rec, state, updatedAt: atIso, version: (rec.version || 1) + 1 });
      return { triggerId: rec.id, status: "unavailable", items: 0 };
    }
    let result;
    try {
      result = await transport.poll({ cursor: (rec.state || {}).cursor || null, parameters: rec.config || {} });
    } catch (e) {
      const failures = ((rec.state || {}).consecutiveFailures || 0) + 1;
      const state = {
        ...rec.state,
        consecutiveFailures: failures,
        lastError: redactSecrets(String((e && e.message) || e), []),
        nextPollAt: new Date(Date.parse(atIso) + backoffDelay(failures, rec.config.intervalMs)).toISOString(),
      };
      await store.putTrigger({ ...rec, state, updatedAt: atIso, version: (rec.version || 1) + 1 });
      await audit("trigger.poll_failed", { triggerId: rec.id, failures }, "system");
      return { triggerId: rec.id, status: "failed", items: 0 };
    }
    const items = Array.isArray(result.items) ? result.items : [];
    const capped = items.slice(0, limits.maxPollItemsPerRun);
    const seen = new Set((rec.state || {}).seenItemHashes || []);
    const fresh = [];
    const freshHashes = [];
    for (const item of capped) {
      const h = await itemHash(item);
      if (!seen.has(h)) { fresh.push(item); freshHashes.push(h); }
    }
    const newSeen = [...seen, ...freshHashes];
    const state = {
      ...(rec.state || {}),
      cursor: result.cursor != null ? result.cursor : (rec.state || {}).cursor,
      seenItemHashes: newSeen.slice(-500),
      lastPollAt: atIso,
      consecutiveFailures: 0,
      lastError: null,
      nextPollAt: new Date(Date.parse(atIso) + (rec.config.intervalMs || limits.minPollIntervalMs)).toISOString(),
    };
    const savedRec = { ...rec, state, updatedAt: atIso, version: (rec.version || 1) + 1 };
    await store.putTrigger(savedRec);
    let emitted = 0;
    for (const item of fresh) {
      const payload = isPlainObject(item) ? item : { value: item };
      const schema = (rec.config || {}).payloadSchema;
      if (schema && validatePayloadAgainstSchema(payload, schema).length) continue;
      const res = await eventBus.publish({
        userId: rec.userId, type: "trigger.poll.changed", source: "poll",
        payload: clone(payload),
        idempotencyKey: "poll:" + rec.id + ":" + (await itemHash(item)),
      });
      if (!res.duplicate) {
        emitted++;
        if (!(res.routeTaskIds || []).length) {
          await enqueueRouteTask({ event: res.event, trigger: savedRec, payload: res.event.payload, triggerType: "poll" });
        }
      }
    }
    await audit("trigger.poll_completed", { triggerId: rec.id, items: capped.length, emitted }, "system");
    return { triggerId: rec.id, status: "ok", items: capped.length, emitted };
  }
  function backoffDelay(failures, intervalMs) {
    const base = Math.min(60000, (intervalMs || 5000) * Math.pow(2, Math.max(0, failures - 1)));
    return Math.max(1000, base);
  }
  async function itemHash(item) {
    const text = stableStringify(item);
    if (shaHexFn) return shaHexFn(text);
    // Fallback FNV-1a (sync, deterministic) if no hash adapter injected.
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return "fnv" + h.toString(16);
  }
  const shaHexFn = deps.sha256HexFn || null;

  /* ---------------- dispatch (TaskService -> Engine) ---------------- */
  async function dispatchPayload(payload) {
    if (!engine || typeof engine.createExecution !== "function") throw new Error("trigger service has no engine");
    return engine.createExecution({
      workflowId: payload.workflowId, owner: "cloud",
      triggerInput: clone(payload.triggerInput || {}),
      triggerType: payload.triggerKind || "trigger",
    });
  }
  // Run through the FULL engine when the injected dep is a narrow shim
  // ({createExecution} only). Deps may provide `fullEngine` explicitly;
  // otherwise the shim itself is probed for runExecution.
  async function runDispatched(execId) {
    const target = deps.fullEngine || engine;
    if (target && typeof target.runExecution === "function") {
      await target.runExecution(execId).catch(() => {});
      return true;
    }
    return false;
  }

  async function processDueTasks({ run = false } = {}) {
    const processed = [];
    const needsApproval = [];
    const deferred = [];
    const all = await store.listTasks({ limit: 1000 });
    for (const task of all) {
      if (task.type !== "workflow.execute") continue;
      if (!task.payload || !task.payload.triggerId) continue;
      if (!["queued", "running"].includes(task.status)) continue;
      if (Date.parse(task.scheduledAt || 0) > Date.parse(now())) continue;
      const payload = task.payload;
      const trig = await store.getTrigger(payload.triggerId);
      const userId = trig ? trig.userId : task.userId;
      // Concurrency gate.
      if (trig) {
        const execs = await store.listExecutions({ workflowId: payload.workflowId, limit: 200 });
        const active = execs.filter((e) => ["queued", "running", "waiting_approval"].includes(e.status));
        if (active.length >= limits.maxConcurrentExecutionsPerWorkflow) {
          deferred.push(task.id);
          continue;
        }
      }
      const riskClass = payload.riskClass || (trig && trig.riskClass) || "read";
      if (riskClass === "sensitive" && policy) {
        const decision = await policy.evaluate({ toolName: "trigger:" + payload.triggerId, riskClass: "sensitive", args: payload.triggerInput || {} });
        if (decision.decision !== "allow") {
          const approval = {
            id: newId("appr"), userId, bridgeId: null,
            toolName: "trigger:" + payload.triggerId,
            payloadHash: decision.payloadHash, status: "pending",
            expiresAt: null, createdAt: now(), decidedAt: null,
            triggerId: payload.triggerId, taskId: task.id,
          };
          await store.insertApproval(approval);
          await taskService.pauseForApproval(task.id, task.version, approval.id);
          needsApproval.push({ taskId: task.id, triggerId: payload.triggerId, approvalId: approval.id, payloadHash: decision.payloadHash });
          await audit("trigger.needs_approval", { triggerId: payload.triggerId, taskId: task.id, approvalId: approval.id }, "system");
          continue;
        }
      }
      // Claim-less dispatch: create the execution, then complete the
      // route task. On creation failure, fail() applies retry/backoff/DLQ.
      const claim = await taskService.claimTask(task.id, { workerId: "trigger-dispatch", leaseSeconds: 30 });
      if (!claim) continue;
      try {
        const exec = await dispatchPayload(payload);
        await taskService.complete(task.id, claim.claimedVersion, { executionId: exec.id });
        processed.push({ taskId: task.id, executionId: exec.id, triggerId: payload.triggerId });
        if (run) await runDispatched(exec.id);
      } catch (e) {
        await taskService.fail(task.id, claim.claimedVersion, e);
        await audit("trigger.dispatch_failed", { triggerId: payload.triggerId, taskId: task.id, error: redactSecrets(String((e && e.message) || e), []) }, "system");
      }
    }
    return { processed, needsApproval, deferred };
  }

  async function decideTriggerApproval(approvalId, decision, { userId, run = false } = {}) {
    const approval = await store.getApproval(approvalId);
    if (!approval) throw new NotFoundError("approval not found");
    if (!approval.triggerId) throw new TriggerError("not_trigger_approval", "approval is not a trigger approval");
    const trig = await store.getTrigger(approval.triggerId);
    if (trig && trig.userId !== userId && userId) throw new NotFoundError("approval not found");
    await store.updateApproval(approvalId, { status: decision === "rejected" ? "rejected" : "approved", decidedAt: now() });
    const task = approval.taskId ? await store.getTask(approval.taskId) : null;
    if (!task) return { status: decision === "rejected" ? "rejected" : "approved" };
    if (decision === "rejected") {
      await taskService.cancel(task.id).catch(() => {});
      await audit("trigger.approval_rejected", { triggerId: approval.triggerId, taskId: task.id }, "user");
      return { status: "rejected", taskId: task.id };
    }
    await taskService.requeue(task.id);
    const fresh = await store.getTask(task.id);
    const payload = fresh.payload;
    const exec = await dispatchPayload(payload);
    const after = await store.getTask(task.id);
    if (after) await taskService.complete(task.id, after.version, { executionId: exec.id }).catch(() => {});
    if (run) await runDispatched(exec.id);
    await audit("trigger.approval_approved", { triggerId: approval.triggerId, taskId: task.id, executionId: exec.id }, "user");
    return { status: "executed", taskId: task.id, executionId: exec.id };
  }

  /* ---------------- local event bridge ---------------- */
  async function handleExecutionFinished(info) {
    const exec = (info && info.execution) || {};
    const status = info.status || exec.status;
    if (!status || !["succeeded", "failed"].includes(status)) return null;
    const type = status === "succeeded" ? "workflow.completed" : "workflow.failed";
    const depth = ((exec.trigger && exec.trigger.input && exec.trigger.input._event) || {}).depth || 0;
    if (depth >= limits.maxChainDepth) {
      const event = await store.insertEvent({
        id: newId("evt"), userId: exec.userId || "local", type, source: "workflow",
        idempotencyKey: null, occurredAt: now(), receivedAt: now(), late: false,
        status: "failed", payload: {}, triggerIds: [], routeTaskIds: [], attempts: 1,
        error: "chain_depth_exceeded", version: 1, createdAt: now(), updatedAt: now(),
      }).catch(() => null);
      return event;
    }
    const payload = {
      executionId: exec.id, workflowId: exec.workflowId, status,
      _event: { depth: depth + 1 },
    };
    const result = await eventBus.publish({
      userId: exec.userId || "local", type, source: "workflow", payload,
    });
    return result.event;
  }

  async function publishLocalEvent({ userId = "local", type, payload = {} } = {}) {
    if (!["network.online", "network.offline", "app.foreground", "data.changed"].includes(type)) {
      throw new TriggerError("invalid_event", "unsupported local event type: " + type);
    }
    return eventBus.publish({ userId, type, source: "local", payload: clone(payload) });
  }

  return {
    createTrigger, getTrigger, listTriggers, updateTrigger, setEnabled, deleteTrigger,
    registerTriggerType, listTriggerTypes, syncFromWorkflow,
    handleWebhook, fireTrigger, tick, runPoll, processDueTasks, decideTriggerApproval,
    routeEvent, handleExecutionFinished, publishLocalEvent,
    limits,
  };
}

function configFromNodeParams(nodeType, params = {}) {
  if (nodeType === "trigger.schedule") {
    if (params.kind) return clone(params);
    return { kind: "cron", expression: params.cron || "0 9 * * *", timezone: params.timezone || "UTC", missed: params.missed || "run_once" };
  }
  if (nodeType === "trigger.poll") {
    return {
      feedId: params.feedId || null,
      url: params.url || null,
      intervalMs: Number(params.intervalMs || 60000),
    };
  }
  if (nodeType === "trigger.event") return { eventType: params.eventType || "workflow.completed" };
  if (nodeType === "trigger.webhook") return { payloadSchema: params.payloadSchema || null };
  return clone(params || {});
}
