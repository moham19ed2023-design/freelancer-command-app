// Phase-8 acceptance: unified Event Bus + Trigger Registry on top of
// the existing Workflow Engine / TaskService. Webhooks (HMAC+timestamp
// +replay+dedupe+rate limit), schedules (cron/timezone/DST/missed
// runs), polling (cursor/dedupe/backoff), local/workflow events,
// sensitive-trigger approvals, resource limits and DLQ. All offline
// with fake transports/clocks; no real accounts or resources.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import {
  InMemoryStore, createVault, createPolicy, createTaskService, createWorkflowEngine,
  createNodeRegistry, createEventBus, createTriggerService, computeNextScheduleRun,
  parseCronExpression, validatePayloadAgainstSchema, matchesEventTypePattern,
  UniqueViolation, SsrfError,
} from "../core/index.js";
import { createNodeCryptoAdapter, sha256HexNode, randomMasterKey } from "../core/crypto-node.js";
import { D1Store } from "../worker-cloudflare/src/d1-store.js";
import { FakeD1 } from "./fake-d1.mjs";

const require = createRequire(import.meta.url);
const BM = require("../../www/js/builder-model.js");

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
const hmac = async (secret, msg) => createHmac("sha256", String(secret)).update(String(msg), "utf8").digest("hex");
const CANARY = "TRIGGER-CANARY-987";

function conn(spec) {
  const o = {};
  for (const [from, ports] of Object.entries(spec)) {
    o[from] = {};
    for (const [port, targets] of Object.entries(ports)) o[from][port] = [targets.map((node) => ({ node, type: "main", index: 0 }))];
  }
  return o;
}
const N = (id, type, parameters = {}) => ({ id, type, typeVersion: 1, position: [0, 0], parameters });

function makeWorld(opts = {}) {
  let t = Date.parse(opts.start || "2026-12-09T00:00:00.000Z");
  const now = () => new Date(t).toISOString();
  const store = opts.store || new InMemoryStore();
  const vault = createVault({ store, cryptoAdapter: createNodeCryptoAdapter({ 1: randomMasterKey() }), now });
  const policy = createPolicy({ hashFn: sha256HexNode, now });
  const tasks = createTaskService({ store, now });
  const nodeRegistry = createNodeRegistry();
  const pollScripts = opts.pollScripts || {};
  const pollCalls = [];
  const pollTransportFactory = (trigger) => ({
    async poll({ cursor, parameters }) {
      pollCalls.push({ triggerId: trigger.id, feedId: parameters.feedId, cursor });
      const script = pollScripts[parameters.feedId] || [];
      const step = script.length ? script.shift() : { items: [], cursor };
      if (step.error) throw new Error(step.error);
      return step;
    },
  });
  const eventBus = createEventBus({ store, taskService: tasks, hashFn: sha256HexNode, now });
  let engine = null;
  const triggers = createTriggerService({
    store, vault, policy, eventBus, taskService: tasks, now,
    engine: { createExecution: (args) => engine.createExecution(args) }, fullEngine: { runExecution: (id) => engine.runExecution(id) },
    nodeRegistry, pollTransportFactory, hmacSha256Hex: hmac,
    randomTokenFn: () => "fixedslug1234567890abc",
    resolver: async () => [{ address: "93.184.216.34", ttl: 300 }],
    allowPrivateHostsForTest: false,
    limits: { minPollIntervalMs: 1000, maxPollTriggersPerUser: 50, ...(opts.limits || {}) },
  });
  eventBus.setRouter((event) => triggers.routeEvent(event));
  engine = createWorkflowEngine({
    store, taskService: tasks, hashFn: sha256HexNode, now, nodeRegistry,
    onExecutionFinished: (info) => triggers.handleExecutionFinished(info),
  });
  async function makeWorkflow({ triggerType = "trigger.manual", params = {}, assignField = "value", assignExpr = "$json.value", name = "wf" } = {}) {
    const graph = {
      name,
      nodes: [N("t", triggerType, params), N("s", "flow.set", { assignments: { [assignField]: assignExpr } })],
      connections: conn({ t: { main: ["s"] } }),
    };
    const { workflow } = await engine.createWorkflow({ graph });
    return workflow.id;
  }
  function rebuildServices() {
    const bus2 = createEventBus({ store, taskService: tasks, hashFn: sha256HexNode, now });
    const trig2 = createTriggerService({
      store, vault, policy, eventBus: bus2, taskService: tasks, now,
      engine: { createExecution: (args) => engine.createExecution(args) }, fullEngine: { runExecution: (id) => engine.runExecution(id) },
      nodeRegistry, pollTransportFactory, hmacSha256Hex: hmac,
      randomTokenFn: () => "fixedslug1234567890abc",
      resolver: async () => [{ address: "93.184.216.34", ttl: 300 }],
      limits: { minPollIntervalMs: 1000 },
    });
    bus2.setRouter((event) => trig2.routeEvent(event));
    return { eventBus: bus2, triggers: trig2 };
  }
  return {
    store, vault, policy, tasks, nodeRegistry, eventBus, triggers, engine, pollCalls, pollScripts,
    now, setNow: (iso) => { t = Date.parse(iso); }, advance: (ms) => { t += ms; }, ms: () => t,
    makeWorkflow, rebuildServices,
  };
}
async function runRouted(w, userId = "local") {
  await w.triggers.processDueTasks({ run: true });
  const execs = await w.store.listExecutions({ limit: 100 });
  return execs.filter((e) => (e.trigger && e.trigger.type !== "manual") || e.owner === "local");
}

/* ---------------- cron / timezone ---------------- */
test("cron: parse validates fields; next-run honors timezone + DST spring/fall", () => {
  assert.throws(() => parseCronExpression("61 * * * *"));
  assert.throws(() => parseCronExpression("* * * *"));
  assert.throws(() => computeNextScheduleRun({ kind: "cron", expression: "* * * * *", timezone: "Not/AZone" }, "2026-01-01T00:00:00.000Z"));
  // Spring forward 2026-03-08 in America/New_York: 02:30 does not exist.
  const spring = computeNextScheduleRun(
    { kind: "cron", expression: "30 2 * * *", timezone: "America/New_York" }, "2026-03-07T12:00:00.000Z");
  assert.equal(spring, "2026-03-08T07:30:00.000Z"); // 02:30 nonexistent -> next valid wall time slot (03:30 EDT = 07:30Z)
  // Fall back 2026-11-01: 01:30 occurs twice; we fire the FIRST (EDT) only.
  const fall = computeNextScheduleRun(
    { kind: "cron", expression: "30 1 * * *", timezone: "America/New_York" }, "2026-11-01T04:00:00.000Z");
  assert.equal(fall, "2026-11-01T05:30:00.000Z");
});

test("cron: daily/weekly/monthly/once/interval next-run calculations", () => {
  assert.equal(
    computeNextScheduleRun({ kind: "daily", time: "09:30", timezone: "America/New_York" }, "2026-12-09T00:00:00.000Z"),
    "2026-12-09T14:30:00.000Z");
  assert.equal(
    computeNextScheduleRun({ kind: "weekly", weekday: 1, time: "08:00", timezone: "UTC" }, "2026-12-09T00:00:00.000Z"),
    "2026-12-14T08:00:00.000Z"); // Dec 9 2026 is Wednesday -> next Monday
  assert.equal(
    computeNextScheduleRun({ kind: "monthly", dayOfMonth: 15, time: "12:00", timezone: "UTC" }, "2026-12-09T00:00:00.000Z"),
    "2026-12-15T12:00:00.000Z");
  assert.equal(
    computeNextScheduleRun({ kind: "monthly", dayOfMonth: 31, time: "12:00", timezone: "UTC" }, "2026-02-01T00:00:00.000Z"),
    "2026-03-31T12:00:00.000Z"); // Feb has no 31st -> skipped, not clamped
  assert.equal(
    computeNextScheduleRun({ kind: "once", at: "2027-01-01T00:00:00.000Z" }, "2026-12-09T00:00:00.000Z"),
    "2027-01-01T00:00:00.000Z");
  assert.equal(
    computeNextScheduleRun({ kind: "once", at: "2026-01-01T00:00:00.000Z" }, "2026-12-09T00:00:00.000Z"),
    null);
  assert.equal(
    computeNextScheduleRun({ kind: "interval", intervalMs: 60000, anchorAt: "2026-12-09T00:00:30.000Z" }, "2026-12-09T00:00:00.000Z"),
    "2026-12-09T00:00:30.000Z");
});

test("schema: payload validation + event type pattern matching", () => {
  const schema = { type: "object", required: ["id"], properties: { id: { type: "integer" }, kind: { type: "string", enum: ["a", "b"] } }, additionalProperties: false };
  assert.equal(validatePayloadAgainstSchema({ id: 1, kind: "a" }, schema).length, 0);
  assert.ok(validatePayloadAgainstSchema({ kind: "a" }, schema).length > 0);
  assert.ok(validatePayloadAgainstSchema({ id: 1, kind: "z" }, schema).length > 0);
  assert.ok(validatePayloadAgainstSchema({ id: 1, extra: 2 }, schema).length > 0);
  assert.ok(matchesEventTypePattern("workflow.*", "workflow.completed"));
  assert.ok(matchesEventTypePattern("*", "anything"));
  assert.ok(!matchesEventTypePattern("workflow.*", "network.online"));
});

/* ---------------- Event Bus ---------------- */
test("eventbus: schema validation, idempotency, cross-user isolation, sanitized history", async () => {
  const w = makeWorld();
  w.eventBus.registerType("custom.ping", { schema: { type: "object", required: ["n"], properties: { n: { type: "number" } } } });
  await assert.rejects(
    () => w.eventBus.publish({ userId: "u1", type: "custom.ping", payload: {} }),
    (e) => e.code === "invalid_event");

  const wfA = await w.makeWorkflow({ triggerType: "trigger.event", assignField: "n", assignExpr: "$json.n" });
  const wfB = await w.makeWorkflow({ triggerType: "trigger.event", assignField: "n", assignExpr: "$json.n" });
  await w.triggers.createTrigger({ userId: "u1", type: "event", name: "A", workflowId: wfA, config: { eventType: "custom.ping" } });
  await w.triggers.createTrigger({ userId: "u2", type: "event", name: "B", workflowId: wfB, config: { eventType: "custom.ping" } });

  const first = await w.eventBus.publish({ userId: "u1", type: "custom.ping", payload: { n: 7, token: CANARY }, idempotencyKey: "k1" });
  assert.equal(first.status, "routed");
  assert.equal(first.routeTaskIds.length, 1);
  const dup = await w.eventBus.publish({ userId: "u1", type: "custom.ping", payload: { n: 7 }, idempotencyKey: "k1" });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.event.id, first.event.id);
  // Same key under another user is a distinct event routed only to B.
  const other = await w.eventBus.publish({ userId: "u2", type: "custom.ping", payload: { n: 9 }, idempotencyKey: "k1" });
  assert.equal(other.duplicate, false);
  assert.notEqual(other.event.id, first.event.id);

  await w.triggers.processDueTasks({ run: true });
  const execs = await w.store.listExecutions({ limit: 100 });
  assert.equal(execs.length, 2);
  assert.equal((await w.store.getExecution(execs.find((e) => e.workflowId === wfA).id)).state.vars.n, 7);
  assert.equal((await w.store.getExecution(execs.find((e) => e.workflowId === wfB).id)).state.vars.n, 9);

  const history = await w.eventBus.listHistory({ userId: "u1" });
  assert.ok(!JSON.stringify(history).includes(CANARY), "history must not contain payload secrets");
  assert.ok(!JSON.stringify(history).includes("payload"), "history projection omits raw payload");
  assert.equal((await w.eventBus.listHistory({ userId: "u2" })).length, 1);
});

test("eventbus: filters (equals/exists/in/pattern) and late/failed handling + retry", async () => {
  const w = makeWorld();
  const wf = await w.makeWorkflow({ triggerType: "trigger.event", assignField: "kind", assignExpr: "$json.kind" });
  await w.triggers.createTrigger({
    userId: "local", type: "event", name: "filtered", workflowId: wf,
    config: { eventType: "data.*" },
    filter: { equals: { kind: "invoice" }, exists: ["amount"], in: { region: ["eg", "sa"] } },
  });
  const miss = await w.eventBus.publish({ userId: "local", type: "data.changed", payload: { kind: "note", amount: 5, region: "eg" }, idempotencyKey: "f1" });
  assert.equal(miss.status, "unrouted");
  const hit = await w.eventBus.publish({ userId: "local", type: "data.changed", payload: { kind: "invoice", amount: 5, region: "sa" }, idempotencyKey: "f2" });
  assert.equal(hit.status, "routed");

  const late = await w.eventBus.publish({
    userId: "local", type: "data.changed", occurredAt: "2026-12-01T00:00:00.000Z",
    payload: { kind: "invoice", amount: 1, region: "eg" }, idempotencyKey: "f3",
  });
  assert.equal(late.event.late, true);

  // Router failure -> event failed; retry after fixing router succeeds.
  const w2 = makeWorld();
  let fail = true;
  w2.eventBus.setRouter(async () => { if (fail) throw new Error("router down"); return { routeTaskIds: [] }; });
  const bad = await w2.eventBus.publish({ userId: "local", type: "network.online", payload: {} });
  assert.equal(bad.status, "failed");
  fail = false;
  const retried = await w2.eventBus.retryFailed(bad.event.id);
  assert.equal(retried.status, "unrouted");
  assert.equal(retried.attempts, 2);
});

/* ---------------- trigger CRUD / isolation ---------------- */
test("triggers: CRUD owner isolation, enable/disable, schedule recompute, webhook cascade delete", async () => {
  const w = makeWorld();
  const wf = await w.makeWorkflow({ triggerType: "trigger.schedule", params: { cron: "0 9 * * *" } });
  const created = await w.triggers.createTrigger({
    userId: "u1", type: "schedule", name: "Daily", workflowId: wf,
    config: { kind: "daily", time: "09:00", timezone: "UTC" },
  });
  assert.equal(created.state.nextRunAt, "2026-12-09T09:00:00.000Z");
  assert.equal(await w.triggers.getTrigger(created.id, { userId: "u2" }), null);
  assert.equal((await w.triggers.listTriggers({ userId: "u2" })).length, 0);

  await w.triggers.setEnabled(created.id, false, { userId: "u1" });
  assert.equal((await w.triggers.getTrigger(created.id, { userId: "u1" })).enabled, false);
  const updated = await w.triggers.updateTrigger(created.id, {
    userId: "u1", config: { kind: "daily", time: "10:00", timezone: "UTC" },
  });
  assert.equal(updated.state.nextRunAt, "2026-12-09T10:00:00.000Z");

  await assert.rejects(() => w.triggers.createTrigger({
    userId: "u1", type: "schedule", name: "Bad", workflowId: wf,
    config: { kind: "cron", expression: "nope", timezone: "UTC" },
  }));

  const hook = await w.triggers.createTrigger({
    userId: "u1", type: "webhook", name: "Hook", workflowId: wf, secret: "whsec-canary",
  });
  assert.equal(hook.webhookPath, "/triggers/webhook/fixedslug1234567890abc");
  assert.ok(!JSON.stringify(hook).includes("whsec-canary"));
  const credId = hook.secretRef;
  assert.ok(await w.store.getCredential(credId));
  await w.triggers.deleteTrigger(hook.id, { userId: "u1" });
  assert.equal(await w.store.getCredential(credId), null);
  assert.equal(await w.triggers.getTrigger(hook.id, { userId: "u1" }), null);
});

/* ---------------- webhook runtime ---------------- */
test("webhook: valid HMAC executes workflow; bad sig/stale/schema/disabled/rate-limit rejected", async () => {
  const w = makeWorld();
  const wf = await w.makeWorkflow({ triggerType: "trigger.webhook", params: { secretRef: "cred_placeholder" } });
  const hook = await w.triggers.createTrigger({
    userId: "local", type: "webhook", name: "Hook", workflowId: wf, secret: "whsec-canary",
    config: { rateLimit: { maxRequests: 2, windowMs: 60000 } },
  });
  const slug = "fixedslug1234567890abc";
  async function signed(payloadObj, { tsSec = Math.floor(w.ms() / 1000), key = "whsec-canary", idem = undefined } = {}) {
    const rawBody = JSON.stringify(payloadObj);
    const sig = await hmac(key, tsSec + "." + rawBody);
    const headers = { "x-webhook-timestamp": String(tsSec), "x-webhook-signature": "sha256=" + sig };
    if (idem) headers["idempotency-key"] = idem;
    return { rawBody, headers };
  }

  const bad = await signed({ value: "x" }, { key: "wrong" });
  assert.equal((await w.triggers.handleWebhook({ slug, rawBody: bad.rawBody, headers: bad.headers })).status, 401);

  const stale = await signed({ value: "x" }, { tsSec: Math.floor(w.ms() / 1000) - 3600 });
  assert.equal((await w.triggers.handleWebhook({ slug, rawBody: stale.rawBody, headers: stale.headers })).status, 401);

  const good = await signed({ value: "WH1", token: CANARY }, { idem: "wh-1" });
  const ok = await w.triggers.handleWebhook({ slug, rawBody: good.rawBody, headers: good.headers });
  assert.equal(ok.status, 202);
  assert.equal(ok.body.status, "accepted");

  const replay = await w.triggers.handleWebhook({ slug, rawBody: good.rawBody, headers: good.headers });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.status, "duplicate");

  await w.triggers.processDueTasks({ run: true });
  const execs = await w.store.listExecutions({ workflowId: wf });
  assert.equal(execs.length, 1);
  assert.equal((await w.store.getExecution(execs[0].id)).state.vars.value, "WH1");

  const auditText = JSON.stringify(await w.store.listAudit({ limit: 500 }));
  const histText = JSON.stringify(await w.eventBus.listHistory({ userId: "local" }));
  assert.ok(!auditText.includes("whsec-canary") && !histText.includes("whsec-canary"));
  assert.ok(!histText.includes(CANARY), "event history must not leak payload secrets");

  // Rate limit: 2 valid in window already consumed (bad-sig counts too is
  // implementation detail; here a third *valid* distinct request trips).
  const third = await signed({ value: "WH3" }, { idem: "wh-3" });
  const limited = await w.triggers.handleWebhook({ slug, rawBody: third.rawBody, headers: third.headers });
  assert.equal(limited.status, 429);

  // Payload schema + disabled.
  const w2 = makeWorld();
  const wf2 = await w2.makeWorkflow({ triggerType: "trigger.webhook", params: { secretRef: "x" } });
  const hook2 = await w2.triggers.createTrigger({
    userId: "local", type: "webhook", name: "Hook2", workflowId: wf2, secret: "s2",
    config: { payloadSchema: { type: "object", required: ["value"], properties: { value: { type: "string" } } } },
  });
  const rawBad = JSON.stringify({ other: 1 });
  const ts = Math.floor(w2.ms() / 1000);
  const resBad = await w2.triggers.handleWebhook({
    slug, rawBody: rawBad,
    headers: { "x-webhook-timestamp": String(ts), "x-webhook-signature": "sha256=" + await hmac("s2", ts + "." + rawBad) },
  });
  assert.equal(resBad.status, 400);
  await w2.triggers.setEnabled(hook2.id, false, { userId: "local" });
  const rawOk = JSON.stringify({ value: "v" });
  const resDis = await w2.triggers.handleWebhook({
    slug, rawBody: rawOk,
    headers: { "x-webhook-timestamp": String(ts), "x-webhook-signature": "sha256=" + await hmac("s2", ts + "." + rawOk) },
  });
  assert.equal(resDis.status, 404);
});

/* ---------------- schedules ---------------- */
test("schedule: tick fires once per slot; missed skip vs run_once; disable blocks", async () => {
  const w = makeWorld();
  const wf = await w.makeWorkflow({ triggerType: "trigger.schedule", params: { cron: "30 9 * * *" } });
  const trig = await w.triggers.createTrigger({
    userId: "local", type: "schedule", name: "Daily", workflowId: wf,
    config: { kind: "daily", time: "09:30", timezone: "America/New_York" },
  });
  assert.equal(trig.state.nextRunAt, "2026-12-09T14:30:00.000Z");
  w.setNow("2026-12-09T14:29:00.000Z");
  assert.equal((await w.triggers.tick()).scheduleEvents.length, 0);
  w.setNow("2026-12-09T14:30:00.000Z");
  const fired = await w.triggers.tick();
  assert.equal(fired.scheduleEvents.length, 1);
  await Promise.all([w.triggers.tick(), w.triggers.tick()]);
  assert.equal((await w.eventBus.listHistory({ userId: "local", type: "trigger.schedule.due" })).length, 1);
  await w.triggers.processDueTasks({ run: true });
  assert.equal((await w.store.listExecutions({ workflowId: wf })).length, 1);

  // Missed: skip advances without firing.
  const wSkip = makeWorld();
  const wfS = await wSkip.makeWorkflow({ triggerType: "trigger.schedule", params: { cron: "0 9 * * *" } });
  await wSkip.triggers.createTrigger({
    userId: "local", type: "schedule", name: "Skip", workflowId: wfS,
    config: { kind: "daily", time: "09:00", timezone: "UTC", missed: "skip" },
  });
  wSkip.setNow("2026-12-12T10:00:00.000Z");
  const skipTick = await wSkip.triggers.tick();
  assert.equal(skipTick.scheduleEvents.length, 0);
  const skipTrig = (await wSkip.triggers.listTriggers({ userId: "local" }))[0];
  assert.equal(skipTrig.state.nextRunAt, "2026-12-13T09:00:00.000Z");

  // Missed: run_once fires latest stored slot exactly once.
  const wRun = makeWorld();
  const wfR = await wRun.makeWorkflow({ triggerType: "trigger.schedule", params: { cron: "0 9 * * *" } });
  await wRun.triggers.createTrigger({
    userId: "local", type: "schedule", name: "OnceCatchup", workflowId: wfR,
    config: { kind: "daily", time: "09:00", timezone: "UTC", missed: "run_once" },
  });
  wRun.setNow("2026-12-12T10:00:00.000Z");
  assert.equal((await wRun.triggers.tick()).scheduleEvents.length, 1);
  assert.equal((await wRun.triggers.tick()).scheduleEvents.length, 0);
  const hist = await wRun.eventBus.listHistory({ userId: "local", type: "trigger.schedule.due" });
  assert.equal(hist.length, 1);

  // Disabled schedule never fires.
  const wDis = makeWorld();
  const wfD = await wDis.makeWorkflow({ triggerType: "trigger.schedule", params: { cron: "* * * * *" } });
  const dis = await wDis.triggers.createTrigger({
    userId: "local", type: "schedule", name: "Dis", workflowId: wfD, enabled: false,
    config: { kind: "cron", expression: "* * * * *", timezone: "UTC" },
  });
  wDis.advance(120000);
  assert.equal((await wDis.triggers.tick()).scheduleEvents.length, 0);
  assert.ok(dis.id);
});

/* ---------------- polling ---------------- */
test("poll: cursor+dedupe+change detection, restart recovery, backoff, SSRF/limits", async () => {
  const scripts = {
    feed1: [
      { items: [{ id: 1, value: "a" }, { id: 2, value: "b" }], cursor: "c1" },
      { items: [{ id: 1, value: "a" }, { id: 2, value: "b" }], cursor: "c1" },
      { items: [{ id: 1, value: "a2" }], cursor: "c2" },
    ],
  };
  const w = makeWorld({ pollScripts: scripts });
  const wf = await w.makeWorkflow({ triggerType: "trigger.poll", params: { feedId: "feed1" } });
  const trig = await w.triggers.createTrigger({
    userId: "local", type: "poll", name: "Feed", workflowId: wf,
    config: { feedId: "feed1", intervalMs: 60000 },
  });
  await w.triggers.runPoll(trig.id, { userId: "local" });
  await w.triggers.processDueTasks({ run: true });
  let execs = await w.store.listExecutions({ workflowId: wf, limit: 100 });
  assert.equal(execs.length, 2);
  let state = (await w.triggers.getTrigger(trig.id, { userId: "local" })).state;
  assert.equal(state.cursor, "c1");
  assert.equal(w.pollCalls[0].cursor, null);

  // Restart recovery: fresh bus/service over same store dedupes by cursor+hash.
  const rebuilt = w.rebuildServices();
  await rebuilt.triggers.runPoll(trig.id, { userId: "local", force: true });
  await rebuilt.triggers.processDueTasks({ run: true });
  execs = await w.store.listExecutions({ workflowId: wf, limit: 100 });
  assert.equal(execs.length, 2);
  assert.equal(w.pollCalls.at(-1).cursor, "c1");

  // Changed content for same id emits again.
  await w.triggers.runPoll(trig.id, { userId: "local", force: true });
  await w.triggers.processDueTasks({ run: true });
  execs = await w.store.listExecutions({ workflowId: wf, limit: 100 });
  assert.equal(execs.length, 3);
  const a2Exec = execs.find((e) => (e.state || {}).vars && e.state.vars.value === "a2") || execs[0];
  assert.equal((await w.store.getExecution(a2Exec.id)).state.vars.value, "a2");
  state = (await w.triggers.getTrigger(trig.id, { userId: "local" })).state;
  assert.equal(state.cursor, "c2");

  // Failure -> error state + backoff, no event; recovery clears it.
  const w2 = makeWorld({ pollScripts: { feed2: [{ error: "upstream 503 with token=abc12345" }, { items: [{ id: 9, value: "ok" }], cursor: "x" }] } });
  const wf2 = await w2.makeWorkflow({ triggerType: "trigger.poll", params: { feedId: "feed2" } });
  const trig2 = await w2.triggers.createTrigger({
    userId: "local", type: "poll", name: "Feed2", workflowId: wf2,
    config: { feedId: "feed2", intervalMs: 1000 },
  });
  await w2.triggers.runPoll(trig2.id, { userId: "local" });
  let st2 = (await w2.triggers.getTrigger(trig2.id, { userId: "local" })).state;
  assert.equal(st2.consecutiveFailures, 1);
  assert.ok(Date.parse(st2.nextPollAt) > w2.ms());
  assert.ok(!st2.lastError.includes("abc12345"), "poll errors redacted");
  assert.equal((await w2.eventBus.listHistory({ userId: "local" })).length, 0);
  w2.advance(2000);
  assert.equal((await w2.triggers.tick()).polls.length, 1);
  st2 = (await w2.triggers.getTrigger(trig2.id, { userId: "local" })).state;
  assert.equal(st2.consecutiveFailures, 0);
  assert.equal(st2.cursor, "x");

  // SSRF + min-interval + per-user cap.
  await assert.rejects(() => w2.triggers.createTrigger({
    userId: "local", type: "poll", name: "Evil", workflowId: wf2,
    config: { url: "https://169.254.169.254/latest/meta-data", intervalMs: 60000 },
  }), SsrfError);
  await assert.rejects(() => w2.triggers.createTrigger({
    userId: "local", type: "poll", name: "TooFast", workflowId: wf2,
    config: { feedId: "feed2", intervalMs: 10 },
  }), (e) => e.code === "invalid_config");

  const w3 = makeWorld({ limits: { maxPollTriggersPerUser: 1 } });
  const wf3 = await w3.makeWorkflow({ triggerType: "trigger.poll", params: { feedId: "f" } });
  await w3.triggers.createTrigger({ userId: "local", type: "poll", name: "P1", workflowId: wf3, config: { feedId: "f", intervalMs: 60000 } });
  await assert.rejects(() => w3.triggers.createTrigger({
    userId: "local", type: "poll", name: "P2", workflowId: wf3, config: { feedId: "f", intervalMs: 60000 },
  }), (e) => e.code === "resource_limit");
});

/* ---------------- manual / local / workflow completion ---------------- */
test("local events: manual fire, network event, workflow completion chaining with depth cap", async () => {
  const w = makeWorld();
  const manualWf = await w.makeWorkflow({ assignField: "value", assignExpr: "$json.value" });
  const manual = await w.triggers.createTrigger({ userId: "local", type: "manual", name: "Btn", workflowId: manualWf });
  await w.triggers.fireTrigger(manual.id, { userId: "local", payload: { value: "manual!" } });
  await w.triggers.processDueTasks({ run: true });
  assert.equal((await w.store.getExecution((await w.store.listExecutions({ workflowId: manualWf }))[0].id)).state.vars.value, "manual!");

  // Source completes -> workflow.completed event -> target runs.
  const targetWf = await w.makeWorkflow({ triggerType: "trigger.event", assignField: "srcExec", assignExpr: "$json.executionId" });
  await w.triggers.createTrigger({
    userId: "local", type: "event", name: "OnComplete", workflowId: targetWf,
    config: { eventType: "workflow.completed" },
    filter: { equals: { workflowId: manualWf } },
  });
  const srcExec = await w.engine.createExecution({ workflowId: manualWf, triggerInput: { value: "src" } });
  await w.engine.runExecution(srcExec.id);
  await w.triggers.processDueTasks({ run: true });
  const targetExecs = await w.store.listExecutions({ workflowId: targetWf });
  assert.equal(targetExecs.length, 1);
  assert.equal((await w.store.getExecution(targetExecs[0].id)).state.vars.srcExec, srcExec.id);

  // Network connectivity local event.
  const netWf = await w.makeWorkflow({ triggerType: "trigger.event", assignField: "online", assignExpr: "$json.online" });
  await w.triggers.createTrigger({ userId: "local", type: "event", name: "Net", workflowId: netWf, config: { eventType: "network.offline" } });
  await w.eventBus.publish({ userId: "local", type: "network.offline", source: "local", payload: { online: false } });
  await w.triggers.processDueTasks({ run: true });
  assert.equal((await w.store.getExecution((await w.store.listExecutions({ workflowId: netWf }))[0].id)).state.vars.online, false);

  // Depth cap: an execution already at depth 3 must not chain further.
  const before = (await w.store.listTasks({ limit: 1000 })).length;
  await w.triggers.handleExecutionFinished({
    execution: {
      id: "exec_fake", workflowId: manualWf, status: "succeeded",
      trigger: { type: "event", input: { _event: { depth: 3 } } },
    },
    status: "succeeded",
  });
  const capped = (await w.eventBus.listHistory({ userId: "local", type: "workflow.completed" }))[0];
  assert.equal(capped.status, "failed");
  assert.match(capped.error, /chain_depth/);
  const afterDepth = await w.triggers.processDueTasks({ run: true });
  assert.equal(afterDepth.processed.length, 0);
  assert.ok((await w.store.listTasks({ limit: 1000 })).length >= before);
});

/* ---------------- sensitive approvals / limits / DLQ ---------------- */
test("policy: sensitive trigger pauses for approval; reject cancels, approve executes", async () => {
  const w = makeWorld();
  const wf = await w.makeWorkflow({ triggerType: "trigger.schedule", params: { cron: "* * * * *" }, assignField: "value", assignExpr: "$json.marker || 'fired'" });
  const trig = await w.triggers.createTrigger({
    userId: "local", type: "schedule", name: "Sensitive", workflowId: wf, riskClass: "sensitive",
    config: { kind: "cron", expression: "* * * * *", timezone: "UTC" },
  });
  assert.equal(trig.state.nextRunAt, "2026-12-09T00:01:00.000Z");
  w.setNow("2026-12-09T00:01:00.000Z");
  await w.triggers.tick();
  const paused = await w.triggers.processDueTasks({ run: true });
  assert.equal(paused.needsApproval.length, 1);
  assert.equal((await w.store.listExecutions({ workflowId: wf })).length, 0);
  const approvalId = paused.needsApproval[0].approvalId;
  const decided = await w.triggers.decideTriggerApproval(approvalId, "approved", { userId: "local", run: true });
  assert.equal(decided.status, "executed");
  assert.equal((await w.store.listExecutions({ workflowId: wf })).length, 1);

  // Rejection path on a second sensitive trigger.
  const w2 = makeWorld();
  const wf2 = await w2.makeWorkflow({ triggerType: "trigger.schedule", params: { cron: "* * * * *" } });
  await w2.triggers.createTrigger({
    userId: "local", type: "schedule", name: "Sensitive2", workflowId: wf2, riskClass: "sensitive",
    config: { kind: "cron", expression: "* * * * *", timezone: "UTC" },
  });
  w2.setNow("2026-12-09T00:01:00.000Z");
  await w2.triggers.tick();
  const paused2 = await w2.triggers.processDueTasks({ run: true });
  const rejected = await w2.triggers.decideTriggerApproval(paused2.needsApproval[0].approvalId, "rejected", { userId: "local" });
  assert.equal(rejected.status, "rejected");
  assert.equal((await w2.store.listExecutions({ workflowId: wf2 })).length, 0);
});

test("reliability: route task retries with backoff then dead-letters; concurrency limit defers", async () => {
  const w = makeWorld();
  await w.triggers.createTrigger({
    userId: "local", type: "event", name: "Broken", workflowId: "wf_missing",
    config: { eventType: "custom.boom" }, retryPolicy: { maxAttempts: 2 },
  });
  await w.eventBus.publish({ userId: "local", type: "custom.boom", payload: {} });
  await w.triggers.processDueTasks({ run: true });
  let tasks = (await w.store.listTasks({ limit: 100 })).filter((t) => t.type === "workflow.execute" && t.payload.triggerId);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, "queued");
  assert.equal(tasks[0].attempts, 1);
  w.advance(5000);
  await w.triggers.processDueTasks({ run: true });
  tasks = (await w.store.listTasks({ limit: 100 })).filter((t) => t.type === "workflow.execute" && t.payload.triggerId);
  assert.equal(tasks[0].status, "dead_letter");

  // Concurrency limit: a queued execution blocks trigger routing until freed.
  const w2 = makeWorld({ limits: { maxConcurrentExecutionsPerWorkflow: 1 } });
  const wf = await w2.makeWorkflow({ assignField: "value", assignExpr: "$json.value" });
  const manual = await w2.triggers.createTrigger({ userId: "local", type: "manual", name: "M", workflowId: wf });
  const blocker = await w2.engine.createExecution({ workflowId: wf, triggerInput: { value: "blocker" } });
  await w2.triggers.fireTrigger(manual.id, { userId: "local", payload: { value: "second" } });
  await w2.triggers.processDueTasks({ run: true });
  assert.equal((await w2.store.listExecutions({ workflowId: wf })).length, 1);
  await w2.engine.cancelExecution(blocker.id);
  w2.advance(5000);
  await w2.triggers.processDueTasks({ run: true });
  const execs = await w2.store.listExecutions({ workflowId: wf, limit: 100 });
  assert.equal(execs.length, 2);
});

/* ---------------- sync from workflow + custom trigger type ---------------- */
test("sync: workflow graph trigger node materializes/refreshes its definition; custom plugin trigger type", async () => {
  const w = makeWorld();
  const wfId = await w.makeWorkflow({
    triggerType: "trigger.schedule",
    params: { kind: "daily", time: "09:00", timezone: "UTC", missed: "skip" },
  });
  const defs = await w.triggers.syncFromWorkflow(wfId, { userId: "local" });
  assert.equal(defs.length, 1);
  assert.equal(defs[0].type, "schedule");
  assert.equal(defs[0].state.nextRunAt, "2026-12-09T09:00:00.000Z");
  // Publish a new version with different params, re-sync updates config.
  await w.engine.saveNewVersion(wfId, {
    name: "wf",
    nodes: [
      N("t", "trigger.schedule", { kind: "daily", time: "10:00", timezone: "UTC", missed: "skip" }),
      N("s", "flow.set", { assignments: { value: "$json.value" } }),
    ],
    connections: conn({ t: { main: ["s"] } }),
  });
  const defs2 = await w.triggers.syncFromWorkflow(wfId, { userId: "local" });
  assert.equal(defs2[0].id, defs[0].id);
  assert.equal(defs2[0].state.nextRunAt, "2026-12-09T10:00:00.000Z");

  // Custom (plugin-style) trigger node type registered in the shared registry.
  w.nodeRegistry.register("com.test.customtrigger", {
    isTrigger: true, description: "custom", riskClass: "read", ports: ["main"],
    parameters: {}, handler: async ({ item }) => ({ item, port: "main" }),
  });
  w.triggers.registerTriggerType({
    type: "com.test.customtrigger", nodeType: "com.test.customtrigger",
    description: "custom", eventType: "custom.ping2",
  });
  const customWf = await w.makeWorkflow({ triggerType: "com.test.customtrigger", assignField: "value", assignExpr: "$json.value" });
  const customDefs = await w.triggers.syncFromWorkflow(customWf, { userId: "local" });
  assert.equal(customDefs[0].type, "com.test.customtrigger");
  await w.eventBus.publish({ userId: "local", type: "custom.ping2", payload: { value: "custom!" } });
  await w.triggers.processDueTasks({ run: true });
  assert.equal((await w.store.getExecution((await w.store.listExecutions({ workflowId: customWf }))[0].id)).state.vars.value, "custom!");
});

/* ---------------- store parity ---------------- */
test("stores: event/trigger persistence + idempotency parity (memory/D1/local)", async () => {
  function memStorage() {
    const m = new Map();
    return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
  }
  const stores = [new InMemoryStore(), new D1Store(new FakeD1()), BM.createLocalStore(memStorage())];
  for (const store of stores) {
    const ev = {
      id: "evt_" + Math.random().toString(36).slice(2), userId: "u1", type: "custom.ping", source: "test",
      idempotencyKey: "kk", occurredAt: "2026-12-09T00:00:00.000Z", receivedAt: "2026-12-09T00:00:00.000Z",
      status: "received", payload: { secret: "x" }, triggerIds: [], routeTaskIds: [], attempts: 0, error: null,
      version: 1, createdAt: "2026-12-09T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z",
    };
    await store.insertEvent(ev);
    await assert.rejects(() => store.insertEvent({ ...ev, id: ev.id + "_2" }), /UNIQUE|duplicate/);
    assert.equal((await store.getEvent(ev.id)).idempotencyKey, "kk");
    assert.equal((await store.listEvents({ userId: "u1" })).length, 1);
    assert.equal((await store.listEvents({ userId: "u2" })).length, 0);

    const trig = {
      id: "trig_" + Math.random().toString(36).slice(2), userId: "u1", type: "webhook", name: "H",
      workflowId: "wf1", nodeId: "t", enabled: true, config: {}, filter: {}, riskClass: "read",
      retryPolicy: { maxAttempts: 3 }, state: {}, webhookSlug: "slug_" + ev.id, webhookSecretRef: "cred_x",
      version: 1, createdAt: "2026-12-09T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z",
    };
    await store.putTrigger(trig);
    assert.equal((await store.getTriggerByWebhookSlug(trig.webhookSlug)).id, trig.id);
    assert.equal((await store.listTriggers({ userId: "u1", type: "webhook" })).length, 1);
    await store.putCredential({ id: "cred_x", ownerKind: "trigger", ownerId: trig.id, label: "s", hint: "x", nonceB64: "n", ciphertextB64: "c", keyVersion: 1, createdAt: trig.createdAt });
    await store.deleteTrigger(trig.id);
    assert.equal(await store.getTrigger(trig.id), null);
    assert.equal(await store.getCredential("cred_x"), null);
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
    console.error(String((e && e.stack) || e).split("\n").slice(0, 8).join("\n"));
  }
}
console.log("\n" + passed + "/" + tests.length + " phase8-trigger tests passed");
if (failures.length) { console.error("FAILED: " + failures.join(", ")); process.exit(1); }
