// Phase-4 Part 1 acceptance: D1 adapter (real SQL shapes via FakeD1),
// workflow/version/execution repositories, fencing, idempotency,
// interface parity across InMemory/D1/Local stores.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import {
  InMemoryStore, createTaskService, createWorkflowEngine, UniqueViolation, FencedError,
} from "../core/index.js";
import { sha256HexNode } from "../core/crypto-node.js";
import { D1Store } from "../worker-cloudflare/src/d1-store.js";
import { FakeD1 } from "./fake-d1.mjs";

const require = createRequire(import.meta.url);
const BM = require("../../www/js/builder-model.js");

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
const N = (id, type, parameters = {}) => ({ id, type, typeVersion: 1, position: [0, 0], parameters });
const G = (name, nodes, connections) => ({ name, nodes, connections });
function conn(spec) {
  const o = {};
  for (const [from, ports] of Object.entries(spec)) {
    o[from] = {};
    for (const [port, targets] of Object.entries(ports)) o[from][port] = [[{ node: targets[0], type: "main", index: 0 }]];
  }
  return o;
}
function makeEngine(store, now = () => new Date().toISOString()) {
  const tasks = createTaskService({ store, now });
  return createWorkflowEngine({ store, taskService: tasks, hashFn: sha256HexNode, now });
}
const simpleGraph = (v) => G("d1-wf", [
  N("t", "trigger.manual"),
  N("s", "flow.set", { assignments: { v: "'" + v + "'" } }),
], conn({ t: { main: ["s"] } }));

test("d1: workflow lifecycle create/version/restore/execute persists in D1 tables", async () => {
  const fake = new FakeD1();
  const engine = makeEngine(new D1Store(fake));
  const { workflow, version: v1 } = await engine.createWorkflow({ graph: simpleGraph("A") });
  const { version: v2 } = await engine.saveNewVersion(workflow.id, simpleGraph("B"), { label: "second" });
  assert.notEqual(v1.id, v2.id);
  const exec = await engine.createExecution({ workflowId: workflow.id, triggerInput: {} });
  const done = await engine.runExecution(exec.id);
  assert.equal(done.status, "succeeded");
  assert.equal(done.state.vars.v, "B");
  // Fresh store instance over the same fake DB sees everything (durability seam).
  const engine2 = makeEngine(new D1Store(fake));
  const versions = await engine2.listVersions(workflow.id);
  assert.equal(versions.length, 2);
  const restored = await engine2.restoreVersion(workflow.id, v1.id);
  assert.equal(restored.version.graph.nodes[1].parameters.assignments.v, "'A'");
  const execs = await engine2.listExecutions({ workflowId: workflow.id });
  assert.equal(execs.length, 1);
  assert.equal(execs[0].status, "succeeded");
  // Raw table sanity: rows really landed in D1-shaped tables.
  assert.equal(fake.table("workflows").size, 1);
  assert.equal(fake.table("workflow_versions").size, 3);
  assert.equal(fake.table("executions").size, 1);
  assert.equal(fake.table("agent_tasks").size, 1);
});

test("d1: workflow versions are immutable at the store layer", async () => {
  const store = new D1Store(new FakeD1());
  const v = { id: "ver_x", workflowId: "wf_x", author: "user", label: null, graph: { name: "x", nodes: [] }, hash: "h", createdAt: "2026-12-09T00:00:00.000Z" };
  await store.putWorkflowVersion(v);
  await assert.rejects(() => store.putWorkflowVersion(v), UniqueViolation);
});

test("d1: task idempotency + fencing via TaskService over D1Store", async () => {
  let t = Date.parse("2026-12-09T00:00:00.000Z");
  const now = () => new Date(t).toISOString();
  const tasks = createTaskService({ store: new D1Store(new FakeD1()), now });
  const a = await tasks.enqueue({ userId: "u", type: "ping", idempotencyKey: "k1" });
  const b = await tasks.enqueue({ userId: "u", type: "ping", idempotencyKey: "k1" });
  assert.equal(b.created, false);
  assert.equal(a.task.id, b.task.id);
  const claim = await tasks.claimNext({ workerId: "w1", leaseSeconds: 10 });
  t += 11000;
  const claim2 = await tasks.claimNext({ workerId: "w2", leaseSeconds: 10 });
  assert.equal(claim2.task.id, a.task.id);
  await assert.rejects(() => tasks.complete(a.task.id, claim.claimedVersion, {}), FencedError);
  const done = await tasks.complete(a.task.id, claim2.claimedVersion, { ok: true });
  assert.equal(done.status, "succeeded");
});

test("d1: execution fencing rejects stale worker writes", async () => {
  let t = Date.parse("2026-12-09T00:00:00.000Z");
  const now = () => new Date(t).toISOString();
  const engine = makeEngine(new D1Store(new FakeD1()), now);
  const { workflow } = await engine.createWorkflow({ graph: simpleGraph("A") });
  const exec = await engine.createExecution({ workflowId: workflow.id, triggerInput: {} });
  const authA = await engine.claimExecution(exec.id, { workerId: "A", leaseSeconds: 10 });
  t += 11000;
  const authB = await engine.claimExecution(exec.id, { workerId: "B", leaseSeconds: 30 });
  assert.ok(authB);
  const doneB = await engine.runClaimed(authB);
  assert.equal(doneB.status, "succeeded");
  await assert.rejects(() => engine.runClaimed(authA), FencedError);
  const stored = await engine.getExecution(exec.id);
  assert.equal(stored.state.vars.v, "A");
});

test("parity: extended repository interface present on Memory, D1, and Local stores", () => {
  const METHODS = ["putWorkflow", "getWorkflow", "listWorkflows", "putWorkflowVersion", "getWorkflowVersion",
    "listWorkflowVersions", "putExecution", "getExecution", "listExecutions", "updateExecutionIfVersion"];
  const memStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const stores = [new InMemoryStore(), new D1Store(new FakeD1()), BM.createLocalStore(memStorage)];
  for (const s of stores) {
    for (const m of METHODS) assert.equal(typeof s[m], "function", s.constructor.name + "." + m);
  }
});

test("schema: D1 and Postgres DDL both define workflow tables", () => {
  const d1 = readFileSync(new URL("../worker-cloudflare/schema-d1.sql", import.meta.url), "utf8");
  const pg = readFileSync(new URL("../worker-supabase/schema-postgres.sql", import.meta.url), "utf8");
  for (const tbl of ["workflows", "workflow_versions", "executions"]) {
    assert.ok(d1.includes("CREATE TABLE IF NOT EXISTS " + tbl), "d1 " + tbl);
    assert.ok(pg.includes("CREATE TABLE IF NOT EXISTS " + tbl), "pg " + tbl);
  }
  assert.ok(pg.includes("FORCE ROW LEVEL SECURITY"), "postgres RLS forced");
  assert.ok(d1.includes("UNIQUE(user_id, idempotency_key)"), "d1 idempotency unique");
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
console.log("\n" + passed + "/" + tests.length + " phase4-d1 tests passed");
if (failures.length) { console.error("FAILED: " + failures.join(", ")); process.exit(1); }
