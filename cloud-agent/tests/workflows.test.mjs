// Phase-1 Workflow Core acceptance tests (M1+M2). Fully local/offline.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  InMemoryStore, createTaskService, createWorkflowEngine, validateWorkflow,
  evaluateExpression, ExpressionError, FencedError, IntegrityError, ValidationError,
} from "../core/index.js";
import { sha256HexNode } from "../core/crypto-node.js";

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function makeEngine() {
  let t = Date.parse("2026-12-09T00:00:00.000Z");
  const now = () => new Date(t).toISOString();
  const store = new InMemoryStore();
  const tasks = createTaskService({ store, now });
  const engine = createWorkflowEngine({ store, taskService: tasks, hashFn: sha256HexNode, now });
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

test("workflow: simple multi-node execution with variables", async () => {
  const { engine } = makeEngine();
  const graph = G("simple", [
    N("t", "trigger.manual"),
    N("s1", "flow.set", { assignments: { n: "$json.base * 2" } }),
    N("c1", "flow.condition", { expression: "$vars.n > 10" }),
    N("s2", "flow.set", { assignments: { result: "$vars.n + 1" } }),
    N("s3", "flow.set", { assignments: { result: "0" } }),
  ], conn({ t: { main: ["s1"] }, s1: { main: ["c1"] }, c1: { true: ["s2"], false: ["s3"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  const exec = await engine.createExecution({ workflowId: workflow.id, triggerInput: { base: 21 } });
  const done = await engine.runExecution(exec.id);
  assert.equal(done.status, "succeeded");
  assert.equal(done.state.vars.n, 42);
  assert.equal(done.state.vars.result, 43);
  assert.ok(done.state.nodeResults.s2);
  assert.ok(!done.state.nodeResults.s3);
});

test("workflow: conditional branch false path", async () => {
  const { engine } = makeEngine();
  const graph = G("branch", [
    N("t", "trigger.manual"),
    N("s1", "flow.set", { assignments: { n: "$json.base * 2" } }),
    N("c1", "flow.condition", { expression: "$vars.n > 10" }),
    N("s2", "flow.set", { assignments: { result: "$vars.n + 1" } }),
    N("s3", "flow.set", { assignments: { result: "0" } }),
  ], conn({ t: { main: ["s1"] }, s1: { main: ["c1"] }, c1: { true: ["s2"], false: ["s3"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  const exec = await engine.createExecution({ workflowId: workflow.id, triggerInput: { base: 3 } });
  const done = await engine.runExecution(exec.id);
  assert.equal(done.state.vars.result, 0);
  assert.ok(done.state.nodeResults.s3);
  assert.ok(!done.state.nodeResults.s2);
});

test("workflow: bounded loop accumulates and terminates", async () => {
  const { engine } = makeEngine();
  const graph = G("loop", [
    N("t", "trigger.manual"),
    N("init", "flow.set", { assignments: { count: "3", acc: "0" } }),
    N("loop1", "flow.loop", { countExpression: "$json.count", maxIterations: 10 }),
    N("body", "flow.set", { assignments: { acc: "($vars.acc ?? 0) + $loop.index" } }),
    N("fin", "flow.set", { assignments: { finalAcc: "$vars.acc" } }),
  ], conn({ t: { main: ["init"] }, init: { main: ["loop1"] }, loop1: { loop: ["body"], done: ["fin"] }, body: { main: ["loop1"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  const exec = await engine.createExecution({ workflowId: workflow.id, triggerInput: {} });
  const done = await engine.runExecution(exec.id);
  assert.equal(done.status, "succeeded");
  assert.equal(done.state.vars.acc, 3); // 0 + 1 + 2
  assert.equal(done.state.vars.finalAcc, 3);
  assert.equal(done.state.nodeResults.loop1.json.count, 3);
});

test("workflow: loop beyond maxIterations fails safe (no unbounded loop)", async () => {
  const { engine } = makeEngine();
  const graph = G("loop-cap", [
    N("t", "trigger.manual"),
    N("loop1", "flow.loop", { countExpression: "999999", maxIterations: 5 }),
    N("body", "flow.set", { assignments: { x: "1" } }),
  ], conn({ t: { main: ["loop1"] }, loop1: { loop: ["body"] }, body: { main: ["loop1"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  const exec = await engine.createExecution({ workflowId: workflow.id, triggerInput: {} });
  const done = await engine.runExecution(exec.id);
  assert.equal(done.status, "failed");
  assert.equal(done.error.code, "loop_limit_exceeded");
});

test("workflow: node retry succeeds within retryMaxAttempts", async () => {
  const { engine } = makeEngine();
  let attempts = 0;
  engine.registerNodeHandler("util.flaky", ({ item }) => {
    attempts++;
    if (attempts < 3) throw new Error("flaky failure " + attempts);
    return { item, port: "main" };
  });
  const graph = G("retry", [
    N("t", "trigger.manual"),
    N("f", "util.flaky", { retryMaxAttempts: 2 }),
  ], conn({ t: { main: ["f"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  const exec = await engine.createExecution({ workflowId: workflow.id, triggerInput: {} });
  const done = await engine.runExecution(exec.id);
  assert.equal(done.status, "succeeded");
  assert.equal(attempts, 3);
});

test("workflow: error branch routes thrown node to handler node", async () => {
  const { engine } = makeEngine();
  const graph = G("errbranch", [
    N("t", "trigger.manual"),
    N("boom", "util.throw", { message: "kaboom" }),
    N("caught", "flow.set", { assignments: { caught: "'yes'" } }),
  ], conn({ t: { main: ["boom"] }, boom: { error: ["caught"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  const exec = await engine.createExecution({ workflowId: workflow.id, triggerInput: {} });
  const done = await engine.runExecution(exec.id);
  assert.equal(done.status, "succeeded");
  assert.equal(done.state.vars.caught, "yes");
  assert.equal(done.state.lastError.message, "kaboom");
  assert.equal(done.state.lastError.nodeId, "boom");
});

test("workflow: node error without error branch fails the execution", async () => {
  const { engine } = makeEngine();
  const graph = G("errfail", [
    N("t", "trigger.manual"),
    N("boom", "util.throw", { message: "unhandled boom" }),
  ], conn({ t: { main: ["boom"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  const exec = await engine.createExecution({ workflowId: workflow.id, triggerInput: {} });
  const done = await engine.runExecution(exec.id);
  assert.equal(done.status, "failed");
  assert.equal(done.error.nodeId, "boom");
  assert.match(done.error.message, /unhandled boom/);
});

test("versions: save, restore older version, hash integrity", async () => {
  const { engine, store } = makeEngine();
  const mkGraph = (v) => G("versioned", [
    N("t", "trigger.manual"),
    N("s", "flow.set", { assignments: { v: "'" + v + "'" } }),
  ], conn({ t: { main: ["s"] } }));
  const { workflow, version: v1 } = await engine.createWorkflow({ graph: mkGraph("A") });
  const { version: v2 } = await engine.saveNewVersion(workflow.id, mkGraph("B"), { author: "user", label: "second" });
  assert.notEqual(v1.id, v2.id);
  const versions = await engine.listVersions(workflow.id);
  assert.equal(versions.length, 2);
  const restored = await engine.restoreVersion(workflow.id, v1.id);
  assert.deepEqual(restored.version.graph, v1.graph);
  assert.notEqual(restored.version.id, v1.id); // restore = new version, never mutation
  // Tamper with the stored snapshot: hash verification must refuse restore + execution.
  const head = restored.version;
  const key = workflow.id + "|" + head.id;
  store.workflowVersions.get(key).graph.nodes[1].parameters.assignments.v = "'HACKED'";
  await assert.rejects(() => engine.restoreVersion(workflow.id, head.id), IntegrityError);
  await assert.rejects(() => engine.createExecution({ workflowId: workflow.id, triggerInput: {} }), IntegrityError);
});

test("expressions: unsafe syntax and escapes are rejected, prototype untouched", async () => {
  const bad = [
    "$json.__proto__.polluted", "$json.constructor.name", "$vars[__proto__]",
    "foo()", "$json.x = 1", "1 +", "$json.x; $json.y", "eval($json.x)",
    "$json[" + "x".repeat(600) + "]", "(".repeat(60) + "1" + ")".repeat(60),
  ];
  for (const expr of bad) {
    assert.throws(() => evaluateExpression(expr, { json: { x: 1 }, vars: {} }), ExpressionError, expr.slice(0, 40));
  }
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  // Safe subset still computes correctly.
  assert.equal(evaluateExpression("$json.a * 2 + 1", { json: { a: 10 } }), 21);
  assert.equal(evaluateExpression("$vars.missing ?? 'fallback'", { vars: {} }), "fallback");
  assert.equal(evaluateExpression("$json.a > 5 ? 'big' : 'small'", { json: { a: 9 } }), "big");
  // No eval/Function anywhere in the evaluator or engine sources.
  for (const f of ["core/expressions.js", "core/engine.js"]) {
    const src = readFileSync(new URL("../" + f, import.meta.url), "utf8");
    assert.ok(!/\beval\s*\(/.test(src), f + " must not call eval");
    assert.ok(!/\bnew\s+Function\s*\(/.test(src), f + " must not use Function constructor");
  }
});

test("validation: duplicates, unknown targets, cycles, credential literals rejected", async () => {
  const dup = validateWorkflow(G("x", [N("a", "trigger.manual"), N("a", "flow.set")], {}));
  assert.ok(dup.errors.some((e) => e.code === "duplicate_node_id"));
  const unknown = validateWorkflow(G("x", [N("t", "trigger.manual"), N("s", "flow.set")], conn({ t: { main: ["nope"] } })));
  assert.ok(unknown.errors.some((e) => e.code === "unknown_connection_target"));
  const cycle = validateWorkflow(G("x", [
    N("t", "trigger.manual"), N("a", "flow.set"), N("b", "flow.set"),
  ], conn({ t: { main: ["a"] }, a: { main: ["b"] }, b: { main: ["a"] } })));
  assert.ok(cycle.errors.some((e) => e.code === "cycle_without_loop"));
  const secret = validateWorkflow(G("x", [
    N("t", "trigger.manual"), N("s", "flow.set", { assignments: { apiKey: "'sk-live-123'" } }),
  ], conn({ t: { main: ["s"] } })));
  assert.ok(secret.errors.some((e) => e.code === "credential_value_in_params"));
  const badExpr = validateWorkflow(G("x", [
    N("t", "trigger.manual"), N("c", "flow.condition", { expression: "$json.__proto__.x" }),
  ], conn({ t: { main: ["c"] } })));
  assert.ok(badExpr.errors.some((e) => e.code === "invalid_expression"));
});

test("execution: resume after partial run does not re-execute completed nodes", async () => {
  const { engine, advance } = makeEngine();
  const counts = { a: 0, b: 0, c: 0 };
  engine.registerNodeHandler("util.count", ({ item, node }) => {
    counts[node.id]++;
    return { item, port: "main" };
  });
  const graph = G("resume", [
    N("t", "trigger.manual"),
    N("a", "util.count"), N("b", "util.count"), N("c", "util.count"),
  ], conn({ t: { main: ["a"] }, a: { main: ["b"] }, b: { main: ["c"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  const exec = await engine.createExecution({ workflowId: workflow.id, triggerInput: {} });
  const partial = await engine.runExecution(exec.id, { maxSteps: 2 });
  assert.equal(partial.status, "running");
  assert.deepEqual({ ...counts }, { a: 1, b: 0, c: 0 });
  advance(31000); // lease expires so the resumed run can claim
  const done = await engine.runExecution(exec.id);
  assert.equal(done.status, "succeeded");
  assert.deepEqual({ ...counts }, { a: 1, b: 1, c: 1 });
});

test("execution: zombie worker cannot overwrite a completed result", async () => {
  const { engine, advance } = makeEngine();
  const graph = G("zombie", [
    N("t", "trigger.manual"),
    N("s", "flow.set", { assignments: { winner: "'B'" } }),
  ], conn({ t: { main: ["s"] } }));
  const { workflow } = await engine.createWorkflow({ graph });
  const exec = await engine.createExecution({ workflowId: workflow.id, triggerInput: {} });
  const authA = await engine.claimExecution(exec.id, { workerId: "A", leaseSeconds: 10 });
  assert.ok(authA);
  advance(11000); // A's lease expires
  const authB = await engine.claimExecution(exec.id, { workerId: "B", leaseSeconds: 30 });
  assert.ok(authB);
  const doneB = await engine.runClaimed(authB);
  assert.equal(doneB.status, "succeeded");
  assert.equal(doneB.state.vars.winner, "B");
  await assert.rejects(() => engine.runClaimed(authA), FencedError);
  const stored = await engine.getExecution(exec.id);
  assert.equal(stored.status, "succeeded");
  assert.equal(stored.state.vars.winner, "B");
});

test("execution: history lists executions newest-first per workflow", async () => {
  const { engine } = makeEngine();
  const graph = G("hist", [N("t", "trigger.manual")], {});
  const { workflow } = await engine.createWorkflow({ graph });
  const e1 = await engine.createExecution({ workflowId: workflow.id, triggerInput: {} });
  await engine.runExecution(e1.id);
  const e2 = await engine.createExecution({ workflowId: workflow.id, triggerInput: {} });
  await engine.runExecution(e2.id);
  const list = await engine.listExecutions({ workflowId: workflow.id });
  assert.equal(list.length, 2);
  assert.equal(list[0].id, e2.id);
  assert.equal(list[0].status, "succeeded");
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
console.log("\n" + passed + "/" + tests.length + " workflow-core tests passed");
if (failures.length) { console.error("FAILED: " + failures.join(", ")); process.exit(1); }
