// Phase-8 Part 2 acceptance: Worker trigger/webhook/event routes over
// FakeD1 — webhook ingress without install token (HMAC-verified),
// trigger CRUD under auth, tick dispatch, scheduled() integration,
// and sensitive-trigger approval through the API. Offline.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import worker from "../worker-cloudflare/src/index.js";
import { D1Store } from "../worker-cloudflare/src/d1-store.js";
import { FakeD1 } from "./fake-d1.mjs";
import { sha256HexNode } from "../core/crypto-node.js";

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
const N = (id, type, parameters = {}) => ({ id, type, typeVersion: 1, position: [0, 0], parameters });
function conn(spec) {
  const o = {};
  for (const [from, ports] of Object.entries(spec)) {
    o[from] = {};
    for (const [port, targets] of Object.entries(ports)) o[from][port] = [targets.map((node) => ({ node, type: "main", index: 0 }))];
  }
  return o;
}
const simpleGraph = (triggerType = "trigger.manual", params = {}) => ({
  name: "api-wf",
  nodes: [N("t", triggerType, params), N("s", "flow.set", { assignments: { value: "$json.value ?? 'fired'" } })],
  connections: conn({ t: { main: ["s"] } }),
});
async function makeEnv(token = "install-secret-A") {
  return {
    DB: new FakeD1(),
    MASTER_KEY_B64: randomBytes(32).toString("base64"),
    TASK_QUEUE: { messages: [], async send(m) { this.messages.push(m); } },
    INSTALL_TOKEN_HASH: await sha256HexNode(token),
  };
}
async function req(env, path, { method = "GET", token = "install-secret-A", body = null, raw = null, headers = {} } = {}) {
  const h = { "content-type": "application/json", ...headers };
  if (token != null) h.authorization = "Bearer " + token;
  return worker.fetch(new Request("https://worker.example" + path, {
    method, headers: h,
    body: raw != null ? raw : (body == null ? undefined : JSON.stringify(body)),
  }), env);
}
async function createWorkflow(env, graph) {
  const res = await req(env, "/workflows", { method: "POST", body: { graph } });
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()).workflow.id;
}
const hmacHex = (secret, msg) => createHmac("sha256", secret).update(msg, "utf8").digest("hex");

test("worker triggers: CRUD under auth, webhook ingress without token, replay deduped", async () => {
  const env = await makeEnv();
  const wfId = await createWorkflow(env, simpleGraph("trigger.webhook", {}));
  const created = await req(env, "/triggers", { method: "POST", body: { type: "webhook", name: "Hook", workflowId: wfId, secret: "whsec-worker" } });
  assert.equal(created.status, 201, await created.clone().text());
  const hook = await created.json();
  assert.ok(hook.webhookPath.startsWith("/triggers/webhook/"));
  assert.ok(!JSON.stringify(hook).includes("whsec-worker"));
  const slug = hook.webhookPath.split("/").pop();

  // Unauthenticated management is refused.
  assert.equal((await req(env, "/triggers", { token: null })).status, 401);
  assert.equal((await req(env, "/triggers", { token: "wrong" })).status, 401);

  // Ingress needs NO install token, only a valid HMAC.
  const rawBody = JSON.stringify({ value: "from-webhook" });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = "sha256=" + hmacHex("whsec-worker", ts + "." + rawBody);
  const headers = { "x-webhook-timestamp": ts, "x-webhook-signature": sig, "idempotency-key": "w1" };
  const ok = await req(env, "/triggers/webhook/" + slug, { method: "POST", token: null, raw: rawBody, headers });
  assert.equal(ok.status, 202, await ok.clone().text());
  const replay = await req(env, "/triggers/webhook/" + slug, { method: "POST", token: null, raw: rawBody, headers });
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).status, "duplicate");

  const bad = await req(env, "/triggers/webhook/" + slug, {
    method: "POST", token: null, raw: rawBody,
    headers: { "x-webhook-timestamp": ts, "x-webhook-signature": "sha256=deadbeef" },
  });
  assert.equal(bad.status, 401);

  // Dispatch + run produces the execution in D1.
  const proc = await req(env, "/events/process", { method: "POST", token: "install-secret-A" });
  assert.equal(proc.status, 200);
  const execs = await (await req(env, "/workflows/" + wfId + "/executions")).json();
  assert.equal(execs.executions.length, 1);
  assert.equal(execs.executions[0].status, "succeeded");
  assert.equal(execs.executions[0].state.vars.value, "from-webhook");

  const events = await (await req(env, "/events")).json();
  assert.ok(events.events.some((e) => e.type === "trigger.webhook.received"));
  assert.ok(!JSON.stringify(events).includes("whsec-worker"));
});

test("worker triggers: schedule tick via scheduled() fires once (idempotent slot)", async () => {
  const env = await makeEnv();
  const wfId = await createWorkflow(env, simpleGraph("trigger.schedule", { cron: "* * * * *" }));
  const created = await req(env, "/triggers", {
    method: "POST",
    body: { type: "schedule", name: "Every minute", workflowId: wfId, config: { kind: "interval", intervalMs: 60000, anchorAt: new Date(Date.now() - 120000).toISOString(), fireLatestPast: true } },
  });
  assert.equal(created.status, 201, await created.clone().text());

  await worker.scheduled({}, env);
  const after1 = await (await req(env, "/workflows/" + wfId + "/executions")).json();
  // Tick creates + (scheduled run:false) only dispatches creation; the
  // /events/process run executes it. Accept either queued or succeeded
  // here, then assert exactly one execution exists.
  assert.equal(after1.executions.length, 1);
  await worker.scheduled({}, env);
  const after2 = await (await req(env, "/workflows/" + wfId + "/executions")).json();
  assert.equal(after2.executions.length, 1);

  // Disable stops future slots.
  const list = await (await req(env, "/triggers")).json();
  const id = list.triggers[0].id;
  const dis = await req(env, "/triggers/" + id + "/disable", { method: "POST" });
  assert.equal(dis.status, 200);
  assert.equal((await dis.json()).enabled, false);
});

test("worker triggers: sensitive schedule pauses for approval, API decision executes it", async () => {
  const env = await makeEnv();
  const wfId = await createWorkflow(env, simpleGraph("trigger.schedule", { cron: "* * * * *" }));
  const created = await req(env, "/triggers", {
    method: "POST",
    body: {
      type: "schedule", name: "Sensitive", workflowId: wfId, riskClass: "sensitive",
      config: { kind: "interval", intervalMs: 60000, anchorAt: new Date(Date.now() - 120000).toISOString(), fireLatestPast: true },
    },
  });
  assert.equal(created.status, 201);
  await worker.scheduled({}, env);
  const approvals = await new D1Store(env.DB).listAudit({ limit: 500 });
  assert.ok(approvals.some((a) => a.action === "trigger.needs_approval"));
  const execs0 = await (await req(env, "/workflows/" + wfId + "/executions")).json();
  assert.equal(execs0.executions.length, 0);

  // Find the pending approval through the audit detail.
  const row = approvals.find((a) => a.action === "trigger.needs_approval");
  const approvalId = row.detail.approvalId;
  const decided = await req(env, "/trigger-approvals/" + approvalId + "/decide", { method: "POST", body: { decision: "approved" } });
  assert.equal(decided.status, 200, await decided.clone().text());
  assert.equal((await decided.json()).status, "executed");
  const execs = await (await req(env, "/workflows/" + wfId + "/executions")).json();
  assert.equal(execs.executions.length, 1);
  assert.equal(execs.executions[0].status, "succeeded");
});

test("worker triggers: manual fire + poll validation (SSRF) over API", async () => {
  const env = await makeEnv();
  const wfId = await createWorkflow(env, simpleGraph("trigger.manual"));
  const manual = await (await req(env, "/triggers", { method: "POST", body: { type: "manual", name: "Btn", workflowId: wfId } })).json();
  const fired = await req(env, "/triggers/" + manual.id + "/fire", { method: "POST", body: { payload: { value: "manual-api" } } });
  assert.equal(fired.status, 200, await fired.clone().text());
  await (await req(env, "/events/process", { method: "POST" })).json();
  const execs = await (await req(env, "/workflows/" + wfId + "/executions")).json();
  assert.equal(execs.executions[0].state.vars.value, "manual-api");

  const evil = await req(env, "/triggers", {
    method: "POST",
    body: { type: "poll", name: "Evil", workflowId: wfId, config: { url: "https://169.254.169.254/latest/meta-data", intervalMs: 60000 } },
  });
  assert.equal(evil.status, 400);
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
console.log("\n" + passed + "/" + tests.length + " phase8-worker tests passed");
if (failures.length) { console.error("FAILED: " + failures.join(", ")); process.exit(1); }
