// Phase-2 acceptance tests: node catalog completeness (switch/merge/wait),
// extensible registry + parameter schemas, finance/notify/poll/webhook
// nodes, logic.approve, external-output redaction, and integration with
// Phase-0 (schedules/tasks/audit) and Phase-1 (engine/versions).
import assert from "node:assert/strict";
import {
  InMemoryStore, createTaskService, createWorkflowEngine, secureCompare, ValidationError,
} from "../core/index.js";
import { sha256HexNode } from "../core/crypto-node.js";

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function makeEngine(opts = {}) {
  let t = Date.parse("2026-12-09T00:00:00.000Z");
  const now = () => new Date(t).toISOString();
  const store = new InMemoryStore();
  const tasks = createTaskService({ store, now });
  const engine = createWorkflowEngine({ store, taskService: tasks, hashFn: sha256HexNode, now, ...opts });
  return { store, tasks, engine, now, advance: (ms) => { t += ms; } };
}
const N = (id, type, parameters = {}) => ({ id, type, typeVersion: 1, position: [0, 0], parameters });
function conn(spec) {
  const o = {};
  for (const [from, ports] of Object.entries(spec)) {
    o[from] = {};
    for (const [port, targets] of Object.entries(ports)) {
      o[from][port] = [targets.map((node) => ({ node, type: "main", index: 0 }))];
    }
  }
  return o;
}
const G = (name, nodes, connections) => ({ name, nodes, connections });

test("switch: routes by computed case value and falls back to default", async () => {
  const { engine } = makeEngine();
  const graph = G("switch", [
    N("t", "trigger.manual"),
    N("sw", "flow.switch", { expression: "$json.kind" }),
    N("inv", "flow.set", { assignments: { outcome: "'inv'" } }),
    N("oth", "flow.set", { assignments: { outcome: "'other'" } }),
  ], conn({ t: { main: ["sw"] }, sw: { "case:invoice": ["inv"], default: ["oth"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  const a = await engine.runExecution((await engine.createExecution({ workflowId: workflow.id, triggerInput: { kind: "invoice" } })).id);
  assert.equal(a.state.vars.outcome, "inv");
  const b = await engine.runExecution((await engine.createExecution({ workflowId: workflow.id, triggerInput: { kind: "refund" } })).id);
  assert.equal(b.state.vars.outcome, "other");
});

test("merge: combines executed upstream outputs (linear and converged branches)", async () => {
  const { engine } = makeEngine();
  const linear = G("merge-linear", [
    N("t", "trigger.manual"),
    N("a", "flow.set", { assignments: { x: "1" } }),
    N("b", "flow.set", { assignments: { y: "$vars.x + 1" } }),
    N("m", "flow.merge", { sources: ["a", "b"] }),
  ], conn({ t: { main: ["a"] }, a: { main: ["b"] }, b: { main: ["m"] } }));
  const wf1 = (await engine.createWorkflow({ graph: linear })).workflow;
  const r1 = await engine.runExecution((await engine.createExecution({ workflowId: wf1.id, triggerInput: {} })).id);
  assert.equal(r1.status, "succeeded");
  assert.equal(r1.state.item.json.x, 1);
  assert.equal(r1.state.item.json.y, 2);

  const branchy = G("merge-branch", [
    N("t", "trigger.manual"),
    N("c", "flow.condition", { expression: "$json.flag" }),
    N("st", "flow.set", { assignments: { branch: "'T'" } }),
    N("sf", "flow.set", { assignments: { branch: "'F'" } }),
    N("m", "flow.merge", { sources: ["st", "sf"] }),
  ], conn({ t: { main: ["c"] }, c: { true: ["st"], false: ["sf"] }, st: { main: ["m"] }, sf: { main: ["m"] } }));
  const wf2 = (await engine.createWorkflow({ graph: branchy })).workflow;
  const rt = await engine.runExecution((await engine.createExecution({ workflowId: wf2.id, triggerInput: { flag: true } })).id);
  assert.equal(rt.state.item.json.branch, "T");
  const rf = await engine.runExecution((await engine.createExecution({ workflowId: wf2.id, triggerInput: { flag: false } })).id);
  assert.equal(rf.state.item.json.branch, "F");
});

test("wait: pauses until duration elapses, then resumes; invalid duration fails", async () => {
  const { engine, advance } = makeEngine();
  const graph = G("wait", [
    N("t", "trigger.manual"),
    N("w", "flow.wait", { durationMs: 60000 }),
    N("s", "flow.set", { assignments: { done: "'yes'" } }),
  ], conn({ t: { main: ["w"] }, w: { main: ["s"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  const exec = await engine.createExecution({ workflowId: workflow.id, triggerInput: {} });
  const first = await engine.runExecution(exec.id);
  assert.equal(first.status, "running");
  assert.ok(first.state.waitUntil, "waitUntil persisted");
  assert.equal(first.state.vars.done, undefined);
  advance(61000);
  const done = await engine.runExecution(exec.id);
  assert.equal(done.status, "succeeded");
  assert.equal(done.state.vars.done, "yes");

  const bad = makeEngine();
  const badGraph = G("wait-bad", [
    N("t", "trigger.manual"),
    N("w", "flow.wait", { durationMs: -5 }),
  ], conn({ t: { main: ["w"] } }));
  const wf = (await bad.engine.createWorkflow({ graph: badGraph })).workflow;
  const failed = await bad.engine.runExecution((await bad.engine.createExecution({ workflowId: wf.id, triggerInput: {} })).id);
  assert.equal(failed.status, "failed");
  assert.equal(failed.error.code, "invalid_params");
});

test("registry: descriptors, parameter schemas, unknown types, legacy registerNodeHandler", async () => {
  const { engine } = makeEngine();
  const types = engine.listNodeTypes();
  const byType = Object.fromEntries(types.map((t) => [t.type, t]));
  for (const t of ["flow.switch", "flow.merge", "flow.wait", "logic.approve", "finance.list_overdue", "notify.email"]) {
    assert.ok(byType[t], "catalog has " + t);
  }
  assert.equal(byType["finance.list_overdue"].riskClass, "read");
  assert.equal(byType["logic.approve"].riskClass, "sensitive");
  engine.registerProvider("util.greet", {
    description: "Greet by mode", riskClass: "draft", ports: ["main"],
    parameters: { mode: { type: "enum", required: true, enum: ["a", "b"] } },
    handler: ({ item, node }) => { item.json.greeted = node.parameters.mode; return { item, port: "main" }; },
  });
  engine.registerNodeHandler("util.legacy", ({ item }) => ({ item, port: "main" }));
  assert.ok(engine.listNodeTypes().some((t) => t.type === "util.legacy"));

  const mk = (params) => G("greet", [N("t", "trigger.manual"), N("g", "util.greet", params)], conn({ t: { main: ["g"] } }));
  const wfOk = (await engine.createWorkflow({ graph: mk({ mode: "a" }) })).workflow;
  const okRun = await engine.runExecution((await engine.createExecution({ workflowId: wfOk.id, triggerInput: {} })).id);
  assert.equal(okRun.status, "succeeded");
  assert.equal(okRun.state.item.json.greeted, "a");
  const wfMissing = (await engine.createWorkflow({ graph: mk({}) })).workflow;
  const missingRun = await engine.runExecution((await engine.createExecution({ workflowId: wfMissing.id, triggerInput: {} })).id);
  assert.equal(missingRun.status, "failed");
  assert.equal(missingRun.error.code, "invalid_params");
  const wfBadEnum = (await engine.createWorkflow({ graph: mk({ mode: "zzz" }) })).workflow;
  const badRun = await engine.runExecution((await engine.createExecution({ workflowId: wfBadEnum.id, triggerInput: {} })).id);
  assert.equal(badRun.error.code, "invalid_params");
  await assert.rejects(
    () => engine.createWorkflow({ graph: G("unknown", [N("t", "trigger.manual"), N("x", "nope.unknown")], conn({ t: { main: ["x"] } })) }),
    ValidationError);
});

test("finance nodes: overdue -> draft -> summarize via injected host", async () => {
  const captured = {};
  const financeHost = {
    listOverdue: async () => ({ count: 2, totalMinorByCurrency: { EGP: 6000000 }, items: [{ clientId: "client-1", totalMinor: 4000000 }, { clientId: "client-2", totalMinor: 2000000 }] }),
    summarizeIncome: async ({ month }) => ({ month: month || "current", totalMinor: 1256250, currency: "EGP" }),
    draftInvoice: async (args) => { captured.draft = args; return { id: "doc1", number: "INV-2026-0002", status: "draft" }; },
  };
  const { engine } = makeEngine({ financeHost });
  const graph = G("finance-flow", [
    N("t", "trigger.manual"),
    N("ov", "finance.list_overdue"),
    N("c", "flow.condition", { expression: "$json.overdue.count > 0" }),
    N("dr", "finance.draft_invoice", {
      clientIdExpression: "$json.overdue.items[0].clientId",
      currencyExpression: "'EGP'",
      amountMinorExpression: "$json.overdue.items[0].totalMinor",
    }),
    N("sum", "finance.summarize_income", { monthExpression: "'2026-12'" }),
  ], conn({ t: { main: ["ov"] }, ov: { main: ["c"] }, c: { true: ["dr"] }, dr: { main: ["sum"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  const done = await engine.runExecution((await engine.createExecution({ workflowId: workflow.id, triggerInput: {} })).id);
  assert.equal(done.status, "succeeded");
  assert.deepEqual(captured.draft, { clientId: "client-1", currency: "EGP", amountMinor: 4000000 });
  assert.equal(done.state.item.json.draft.status, "draft");
  assert.equal(done.state.item.json.incomeSummary.totalMinor, 1256250);
  assert.equal(done.state.item.json.incomeSummary.month, "2026-12");
});

test("finance nodes: missing host fails the node cleanly", async () => {
  const { engine } = makeEngine();
  const graph = G("finance-missing", [N("t", "trigger.manual"), N("ov", "finance.list_overdue")], conn({ t: { main: ["ov"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  const done = await engine.runExecution((await engine.createExecution({ workflowId: workflow.id, triggerInput: {} })).id);
  assert.equal(done.status, "failed");
  assert.match(done.error.message, /finance host unavailable/);
});

test("notify + external redaction: sender receives template output, secrets never stored", async () => {
  const sent = [];
  const { engine, store } = makeEngine({ notifySenders: { email: async (m) => { sent.push(m); } } });
  engine.registerProvider("util.echo_secret", {
    riskClass: "read", external: true, ports: ["main"],
    handler: async ({ item }) => ({ item: { json: { ...item.json, debug: "token SECRET_XYZ end" } }, port: "main", secrets: ["SECRET_XYZ"] }),
  });
  const graph = G("notify-flow", [
    N("t", "trigger.manual"),
    N("em", "notify.email", { toExpression: "'client@example.com'", subject: "Invoice {{$json.number}}", bodyTemplate: "debug access_token=SECRET_XYZ end" }),
    N("ec", "util.echo_secret"),
  ], conn({ t: { main: ["em"] }, em: { main: ["ec"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  const done = await engine.runExecution((await engine.createExecution({ workflowId: workflow.id, triggerInput: { number: "INV-1" } })).id);
  assert.equal(done.status, "succeeded");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, "Invoice INV-1");
  assert.ok(!sent[0].body.includes("SECRET_XYZ"), "email body redacted");
  assert.ok(!JSON.stringify(done.state.nodeResults).includes("SECRET_XYZ"), "stored node results redacted");
  assert.ok(!JSON.stringify(await store.listAudit({})).includes("SECRET_XYZ"));
});

test("webhook: secret helper gates execution creation (ingress contract)", async () => {
  assert.equal(secureCompare("s3cr3t-value", "s3cr3t-value"), true);
  assert.equal(secureCompare("s3cr3t-value", "s3cr3t-valuf"), false);
  assert.equal(secureCompare("short", "a-much-longer-secret"), false);
  const { engine } = makeEngine();
  const graph = G("hook", [
    N("h", "trigger.webhook", { secretRef: "cred_wh_1" }),
    N("s", "flow.set", { assignments: { received: "'yes'" } }),
  ], conn({ h: { main: ["s"] } }));
  const { workflow } = await engine.createWorkflow({ graph }); // secretRef is a reference, not a literal: must validate
  const expected = "shared-secret-1";
  let created = 0;
  async function ingress(provided, payload) {
    if (!secureCompare(provided, expected)) return null;
    created++;
    return engine.createExecution({ workflowId: workflow.id, triggerInput: payload, triggerType: "webhook" });
  }
  assert.equal(await ingress("wrong-secret", { amount: 5 }), null);
  assert.equal(created, 0);
  const exec = await ingress("shared-secret-1", { amount: 5 });
  assert.ok(exec.id);
  const done = await engine.runExecution(exec.id);
  assert.equal(done.state.vars.received, "yes");
  assert.equal(done.state.item.json.amount, 5);
});

test("poll: cursor persists into vars and items flow downstream", async () => {
  const pollTransportFactory = () => ({
    poll: async ({ cursor }) => cursor ? { items: ["b"], cursor: "c3" } : { items: ["a1", "a2"], cursor: "c2" },
  });
  const { engine } = makeEngine({ pollTransportFactory });
  const graph = G("poll", [
    N("p", "trigger.poll", { feedId: "demo" }),
    N("s", "flow.set", { assignments: { firstCursor: "$vars.__pollCursor" } }),
  ], conn({ p: { main: ["s"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  const done = await engine.runExecution((await engine.createExecution({ workflowId: workflow.id, triggerInput: {} })).id);
  assert.equal(done.status, "succeeded");
  assert.deepEqual(done.state.item.json.items, ["a1", "a2"]);
  assert.equal(done.state.vars.__pollCursor, "c2");
  assert.equal(done.state.vars.firstCursor, "c2");
});

test("approve: execution pauses for approval, resumes on approve, fails on reject", async () => {
  const { engine, store } = makeEngine();
  const graph = G("approve-flow", [
    N("t", "trigger.manual"),
    N("ap", "logic.approve"),
    N("s", "flow.set", { assignments: { approved: "'yes'" } }),
  ], conn({ t: { main: ["ap"] }, ap: { main: ["s"] } }));
  const { workflow } = await engine.createWorkflow({ graph });

  const exec1 = await engine.createExecution({ workflowId: workflow.id, triggerInput: {} });
  const paused = await engine.runExecution(exec1.id);
  assert.equal(paused.status, "waiting_approval");
  const approvalId = paused.state.pendingApproval.approvalId;
  assert.ok(approvalId);
  assert.equal((await store.getApproval(approvalId)).status, "pending");
  assert.equal(paused.state.vars.approved, undefined);
  await engine.decideApproval(approvalId, "approved");
  await engine.resumeExecution(exec1.id);
  const done = await engine.runExecution(exec1.id);
  assert.equal(done.status, "succeeded");
  assert.equal(done.state.vars.approved, "yes");

  const exec2 = await engine.createExecution({ workflowId: workflow.id, triggerInput: {} });
  const paused2 = await engine.runExecution(exec2.id);
  await engine.decideApproval(paused2.state.pendingApproval.approvalId, "rejected");
  const resumed = await engine.resumeExecution(exec2.id);
  assert.equal(resumed.status, "failed");
  assert.equal(resumed.error.code, "approval_rejected");
  assert.equal(resumed.state.vars.approved, undefined);
});

test("integration: schedule materialization (Phase 0) drives a workflow execution (Phase 1)", async () => {
  const { engine, tasks, store, now } = makeEngine();
  const graph = G("sched-exec", [
    N("t", "trigger.schedule", { cron: "0 9 * * *" }),
    N("s", "flow.set", { assignments: { fired: "'yes'" } }),
  ], conn({ t: { main: ["s"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  await store.putSchedule({
    id: "sch1", userId: "local", type: "workflow.execute",
    payload: { workflowId: workflow.id }, intervalMs: 60000,
    nextSlotAt: now(), enabled: true,
  });
  const made = await tasks.materializeSchedules();
  assert.equal(made.length, 1);
  assert.equal(made[0].type, "workflow.execute");
  const again = await tasks.materializeSchedules();
  assert.equal(again.length, 0); // deterministic: same slot never fires twice
  const exec = await engine.createExecution({ workflowId: made[0].payload.workflowId, triggerInput: {}, triggerType: "schedule" });
  const done = await engine.runExecution(exec.id);
  assert.equal(done.status, "succeeded");
  assert.equal(done.state.vars.fired, "yes");
  const audit = await store.listAudit({});
  assert.ok(audit.some((a) => a.action === "execution.created"));
  assert.ok(audit.some((a) => a.action === "execution.succeeded"));
});

test("registry: invalid output port from a handler fails the node", async () => {
  const { engine } = makeEngine();
  engine.registerProvider("util.badport", {
    riskClass: "draft", ports: ["main"],
    handler: async ({ item }) => ({ item, port: "nope" }),
  });
  const graph = G("badport", [N("t", "trigger.manual"), N("b", "util.badport")], conn({ t: { main: ["b"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  const done = await engine.runExecution((await engine.createExecution({ workflowId: workflow.id, triggerInput: {} })).id);
  assert.equal(done.status, "failed");
  assert.equal(done.error.code, "invalid_output_port");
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
console.log("\n" + passed + "/" + tests.length + " workflow-phase2 tests passed");
if (failures.length) { console.error("FAILED: " + failures.join(", ")); process.exit(1); }
