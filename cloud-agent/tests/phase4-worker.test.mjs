// Phase-4 Part 2 acceptance: Worker API over D1 (FakeD1), auth,
// queue/scheduled runtime, sync import/export, deployment isolation.
import assert from "node:assert/strict";
import worker from "../worker-cloudflare/src/index.js";
import { D1Store } from "../worker-cloudflare/src/d1-store.js";
import { FakeD1 } from "./fake-d1.mjs";
import { sha256HexNode } from "../core/crypto-node.js";
import { stableStringify } from "../core/util.js";

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
const N = (id, type, parameters = {}) => ({ id, type, typeVersion: 1, position: [0, 0], parameters });
function conn(spec) {
  const o = {};
  for (const [from, ports] of Object.entries(spec)) {
    o[from] = {};
    for (const [port, targets] of Object.entries(ports)) o[from][port] = [[{ node: targets[0], type: "main", index: 0 }]];
  }
  return o;
}
const simpleGraph = (v) => ({
  name: "api-wf",
  nodes: [N("t", "trigger.manual"), N("s", "flow.set", { assignments: { v: "'" + v + "'" } })],
  connections: conn({ t: { main: ["s"] } }),
});

async function makeEnv(token = "install-secret-A") {
  return {
    DB: new FakeD1(),
    TASK_QUEUE: { messages: [], async send(m) { this.messages.push(m); } },
    INSTALL_TOKEN_HASH: await sha256HexNode(token),
  };
}
async function req(env, path, { method = "GET", token = "install-secret-A", body = null } = {}) {
  const headers = { "content-type": "application/json" };
  if (token != null) headers.authorization = "Bearer " + token;
  return worker.fetch(new Request("https://worker.example" + path, {
    method,
    headers,
    body: body == null ? undefined : JSON.stringify(body),
  }), env);
}
async function drainQueue(env) {
  const msgs = env.TASK_QUEUE.messages.splice(0);
  await worker.queue({ messages: msgs.map((body) => ({ body, ack() {} })) }, env);
  return msgs.length;
}

test("worker: health open, everything else fail-closed without valid token", async () => {
  const env = await makeEnv();
  const health = await req(env, "/health", { token: null });
  assert.equal(health.status, 200);
  assert.equal((await health.json()).adapter, "cloudflare");
  assert.equal((await req(env, "/workflows", { token: null })).status, 401);
  assert.equal((await req(env, "/workflows", { token: "wrong-token" })).status, 401);
  const noHashEnv = { DB: new FakeD1(), TASK_QUEUE: { messages: [], async send() {} } };
  assert.equal((await req(noHashEnv, "/workflows", { token: "anything" })).status, 401);
});

test("worker: workflow CRUD + versions + restore over API", async () => {
  const env = await makeEnv();
  const createdRes = await req(env, "/workflows", { method: "POST", body: { graph: simpleGraph("A") } });
  assert.equal(createdRes.status, 201);
  const created = await createdRes.json();
  const wfId = created.workflow.id;
  const v2Res = await req(env, "/workflows/" + wfId + "/versions", { method: "POST", body: { graph: simpleGraph("B"), label: "second" } });
  assert.equal(v2Res.status, 201);
  const list = await (await req(env, "/workflows/" + wfId + "/versions")).json();
  assert.equal(list.versions.length, 2);
  const restored = await (await req(env, "/workflows/" + wfId + "/restore", { method: "POST", body: { versionId: created.version.id } })).json();
  assert.equal(restored.version.graph.nodes[1].parameters.assignments.v, "'A'");
  const head = await (await req(env, "/workflows/" + wfId)).json();
  assert.equal(head.version.id, restored.version.id);
  assert.equal((await req(env, "/workflows/does-not-exist")).status, 404);
});

test("worker: execution via queue runs to completion in D1", async () => {
  const env = await makeEnv();
  const created = await (await req(env, "/workflows", { method: "POST", body: { graph: simpleGraph("Q") } })).json();
  const wfId = created.workflow.id;
  const execRes = await req(env, "/workflows/" + wfId + "/executions", { method: "POST", body: { triggerInput: {} } });
  assert.equal(execRes.status, 202);
  const exec = await execRes.json();
  assert.equal(env.TASK_QUEUE.messages.length, 1);
  assert.equal(env.TASK_QUEUE.messages[0].executionId, exec.id);
  await drainQueue(env);
  const after = await (await req(env, "/executions/" + exec.id)).json();
  assert.equal(after.status, "succeeded");
  assert.equal(after.state.vars.v, "Q");
  const inDb = await new D1Store(env.DB).getExecution(exec.id);
  assert.equal(inDb.status, "succeeded");
});

test("worker: cancel before run prevents execution", async () => {
  const env = await makeEnv();
  const created = await (await req(env, "/workflows", { method: "POST", body: { graph: simpleGraph("C") } })).json();
  const exec = await (await req(env, "/workflows/" + created.workflow.id + "/executions", { method: "POST", body: {} })).json();
  const cancelled = await (await req(env, "/executions/" + exec.id + "/cancel", { method: "POST", body: {} })).json();
  assert.equal(cancelled.status, "cancelled");
  await drainQueue(env);
  const after = await (await req(env, "/executions/" + exec.id)).json();
  assert.equal(after.status, "cancelled");
  assert.equal(after.state.vars.v, undefined);
});

test("worker: scheduled workflow fires once per slot", async () => {
  const env = await makeEnv();
  const created = await (await req(env, "/workflows", { method: "POST", body: { graph: simpleGraph("S") } })).json();
  const wfId = created.workflow.id;
  const store = new D1Store(env.DB);
  await store.putSchedule({
    id: "sch1", userId: "local", type: "workflow.execute",
    payload: { workflowId: wfId }, intervalMs: 60000,
    nextSlotAt: new Date().toISOString(), enabled: true,
  });
  await worker.scheduled({}, env);
  assert.equal(env.TASK_QUEUE.messages.length, 1);
  await drainQueue(env);
  let execs = await (await req(env, "/workflows/" + wfId + "/executions")).json();
  assert.equal(execs.executions.length, 1);
  assert.equal(execs.executions[0].status, "succeeded");
  await worker.scheduled({}, env); // same slot: no duplicate
  assert.equal(env.TASK_QUEUE.messages.length, 0);
  execs = await (await req(env, "/workflows/" + wfId + "/executions")).json();
  assert.equal(execs.executions.length, 1);
});

test("worker: deployments are isolated (token + data)", async () => {
  const envA = await makeEnv("install-secret-A");
  const envB = await makeEnv("install-secret-B");
  const created = await (await req(envA, "/workflows", { method: "POST", body: { graph: simpleGraph("A") } })).json();
  const wfId = created.workflow.id;
  // B's token cannot read A's deployment data; A's token is invalid on B.
  assert.equal((await req(envB, "/workflows/" + wfId, { token: "install-secret-B" })).status, 404);
  assert.equal((await req(envB, "/workflows/" + wfId, { token: "install-secret-A" })).status, 401);
  const listB = await (await req(envB, "/workflows", { token: "install-secret-B" })).json();
  assert.equal(listB.workflows.length, 0);
});

test("worker: generic ping task idempotency over API", async () => {
  const env = await makeEnv();
  const r1 = await req(env, "/tasks", { method: "POST", body: { type: "ping", idempotencyKey: "p1" } });
  assert.equal(r1.status, 201);
  const t1 = (await r1.json()).task;
  const r2 = await req(env, "/tasks", { method: "POST", body: { type: "ping", idempotencyKey: "p1" } });
  assert.equal(r2.status, 200);
  assert.equal((await r2.json()).task.id, t1.id);
  await worker.queue({ messages: [{ body: { taskId: t1.id }, ack() {} }] }, env);
  const after = await (await req(env, "/tasks/" + t1.id)).json();
  assert.equal(after.status, "succeeded");
});

test("worker: approval pause/resume through API + queue", async () => {
  const env = await makeEnv();
  const graph = {
    name: "approve-api",
    nodes: [N("t", "trigger.manual"), N("ap", "logic.approve"), N("s", "flow.set", { assignments: { approved: "'yes'" } })],
    connections: conn({ t: { main: ["ap"] }, ap: { main: ["s"] } }),
  };
  const created = await (await req(env, "/workflows", { method: "POST", body: { graph } })).json();
  const exec = await (await req(env, "/workflows/" + created.workflow.id + "/executions", { method: "POST", body: {} })).json();
  await drainQueue(env);
  let cur = await (await req(env, "/executions/" + exec.id)).json();
  assert.equal(cur.status, "waiting_approval");
  const approvalId = cur.state.pendingApproval.approvalId;
  const decided = await req(env, "/approvals/" + approvalId + "/decide", { method: "POST", body: { decision: "approved" } });
  assert.equal(decided.status, 200);
  const resumed = await (await req(env, "/executions/" + exec.id + "/resume", { method: "POST", body: {} })).json();
  assert.equal(resumed.status, "queued");
  assert.equal(env.TASK_QUEUE.messages.length, 1);
  await drainQueue(env);
  cur = await (await req(env, "/executions/" + exec.id)).json();
  assert.equal(cur.status, "succeeded");
  assert.equal(cur.state.vars.approved, "yes");
});

test("worker: sync import is idempotent, tampered hash refused, export returns all", async () => {
  const env = await makeEnv();
  const graph = simpleGraph("SYNC");
  const hash = await sha256HexNode(stableStringify(graph));
  const payload = {
    workflows: [{
      workflow: { id: "wf_sync1", name: "sync-wf", headVersionId: "ver_sync1", createdAt: "2026-12-09T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z" },
      versions: [{ id: "ver_sync1", workflowId: "wf_sync1", author: "user", label: null, graph, hash, createdAt: "2026-12-09T00:00:00.000Z" }],
    }],
  };
  const first = await (await req(env, "/sync/import", { method: "POST", body: payload })).json();
  assert.deepEqual(first.imported, { workflows: 1, versions: 1 });
  const second = await (await req(env, "/sync/import", { method: "POST", body: payload })).json();
  assert.deepEqual(second.imported, { workflows: 0, versions: 0 });
  const exported = await (await req(env, "/sync/export")).json();
  assert.equal(exported.workflows.length, 1);
  assert.equal(exported.versionsByWorkflow.wf_sync1.length, 1);
  const tampered = JSON.parse(JSON.stringify(payload));
  tampered.workflows[0].versions[0].graph.nodes[1].parameters.assignments.v = "'EVIL'";
  tampered.workflows[0].workflow.id = "wf_sync2";
  tampered.workflows[0].versions[0].workflowId = "wf_sync2";
  const bad = await req(env, "/sync/import", { method: "POST", body: tampered });
  assert.equal(bad.status, 400);
});

test("worker: responses never contain the installation token", async () => {
  const env = await makeEnv("install-secret-A");
  const created = await req(env, "/workflows", { method: "POST", body: { graph: simpleGraph("Z") } });
  const text = await created.text();
  assert.ok(!text.includes("install-secret-A"));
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
console.log("\n" + passed + "/" + tests.length + " phase4-worker tests passed");
if (failures.length) { console.error("FAILED: " + failures.join(", ")); process.exit(1); }
