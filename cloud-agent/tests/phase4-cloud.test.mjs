// Phase-4 Part 3 acceptance: Cloudflare provisioning client (fake CF
// API), single-file worker bundle, cloud-client merge + publish/run
// integration against the real worker handlers, secure-store guards.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import worker from "../worker-cloudflare/src/index.js";
import { createCloudflareProvisioner, ProvisioningError, splitSqlStatements } from "../core/provisioning.js";
import { InMemoryStore, stableStringify } from "../core/index.js";
import { sha256HexNode } from "../core/crypto-node.js";
import { FakeD1 } from "./fake-d1.mjs";

const require = createRequire(import.meta.url);
const FCCloudClient = require("../../www/js/cloud-client.js");

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

class FakeCloudflare {
  constructor() {
    this.dbs = []; this.queues = []; this.scripts = new Map();
    this.secrets = []; this.schedules = null; this.schemaStatements = [];
    this.failSchema = false; this.dbSeq = 0; this.qSeq = 0;
  }
  async fetch(url, init = {}) {
    const u = new URL(url);
    const path = u.pathname;
    const method = init.method || "GET";
    const ok = (result, status = 200) => ({ ok: status < 300, status, json: async () => ({ success: true, result }) });
    const fail = (message, status = 400) => ({ ok: false, status, json: async () => ({ success: false, errors: [{ message }] }) });
    if (u.hostname.endsWith(".workers.dev") && path === "/health") return { ok: true, status: 200, json: async () => ({ ok: true, adapter: "cloudflare" }) };
    const auth = (init.headers && (init.headers.authorization || init.headers.Authorization)) || "";
    if (!auth.includes("good-token")) return fail("Invalid token", 401);
    if (path.endsWith("/tokens/verify")) return ok({ status: "active" });
    if (method === "GET" && /\/d1\/database$/.test(path)) return ok(this.dbs);
    if (method === "POST" && /\/d1\/database$/.test(path)) {
      const body = JSON.parse(init.body);
      if (this.dbs.some((d) => d.name === body.name)) return fail("already exists");
      const db = { uuid: "db-" + (++this.dbSeq), name: body.name };
      this.dbs.push(db);
      return ok(db);
    }
    const qMatch = path.match(/\/d1\/database\/([^/]+)\/query$/);
    if (method === "POST" && qMatch) {
      if (this.failSchema) return fail("schema boom", 500);
      this.schemaStatements.push(JSON.parse(init.body).sql);
      return ok([{ success: true }]);
    }
    if (method === "DELETE" && /\/d1\/database\/([^/]+)$/.test(path)) {
      const id = path.match(/\/d1\/database\/([^/]+)$/)[1];
      this.dbs = this.dbs.filter((d) => d.uuid !== id);
      return ok({ uuid: id });
    }
    if (method === "GET" && /\/queues$/.test(path)) return ok(this.queues);
    if (method === "POST" && /\/queues$/.test(path)) {
      const body = JSON.parse(init.body);
      if (this.queues.some((q) => q.queue_name === body.queue_name)) return fail("already exists");
      const q = { queue_id: "q-" + (++this.qSeq), queue_name: body.queue_name };
      this.queues.push(q);
      return ok(q);
    }
    if (method === "DELETE" && /\/queues\/([^/]+)$/.test(path)) {
      const id = path.match(/\/queues\/([^/]+)$/)[1];
      this.queues = this.queues.filter((q) => q.queue_id !== id);
      return ok({ id });
    }
    const scriptMatch = path.match(/\/workers\/scripts\/([^/]+)(?:\/(schedules|secrets))?$/);
    if (scriptMatch) {
      const [, name, sub] = scriptMatch;
      if (method === "PUT" && !sub) {
        const form = init.body;
        const metadata = JSON.parse(await form.get("metadata").text());
        const code = await form.get("index.js").text();
        this.scripts.set(name, { metadata, code });
        return ok({ id: name });
      }
      if (method === "PUT" && sub === "schedules") { this.schedules = JSON.parse(init.body); return ok({}); }
      if (method === "PUT" && sub === "secrets") { this.secrets.push(JSON.parse(init.body)); return ok({}); }
      if (method === "DELETE" && !sub) { this.scripts.delete(name); return ok({ id: name }); }
    }
    if (method === "GET" && /\/workers\/subdomain$/.test(path)) return ok({ subdomain: "acct-123" });
    return fail("unmocked " + method + " " + path, 404);
  }
}

const SCHEMA = readFileSync(new URL("../worker-cloudflare/schema-d1.sql", import.meta.url), "utf8");
const CODE = "export default { async fetch() { return new Response('phase4-cloudflare-v1'); } };";

test("provisioning: happy path creates db/queue/schema/worker/cron/secrets + health", async () => {
  const fake = new FakeCloudflare();
  const provisioner = createCloudflareProvisioner({ fetchFn: (u, o) => fake.fetch(u, o) });
  const result = await provisioner.provision({
    token: "good-token", accountId: "acct1", workerCode: CODE, schemaSql: SCHEMA,
    installTokenHash: "hash123", masterKeyB64: "bWFzdGVy",
  });
  assert.equal(result.endpoint, "https://freelancer-ledger-agent.acct-123.workers.dev");
  assert.equal(result.databaseId, "db-1");
  assert.ok(fake.schemaStatements.length >= 10, "schema statements applied: " + fake.schemaStatements.length);
  const script = fake.scripts.get("freelancer-ledger-agent");
  assert.ok(script, "worker uploaded");
  const bindingTypes = script.metadata.bindings.map((b) => b.name);
  assert.ok(bindingTypes.includes("DB") && bindingTypes.includes("TASK_QUEUE"));
  assert.ok(script.code.includes("phase4-cloudflare-v1"));
  assert.deepEqual(fake.schedules.triggers, [{ cron: "* * * * *" }]);
  assert.deepEqual(fake.secrets.map((s) => s.name).sort(), ["INSTALL_TOKEN_HASH", "MASTER_KEY_B64"]);
  assert.deepEqual(result.completedSteps, ["verify_token", "create_d1", "create_queue", "apply_schema", "upload_worker", "set_cron", "set_secrets", "health_check"]);
});

test("provisioning: schema failure is resumable and reuses created resources", async () => {
  const fake = new FakeCloudflare();
  fake.failSchema = true;
  const provisioner = createCloudflareProvisioner({ fetchFn: (u, o) => fake.fetch(u, o) });
  let err = null;
  try {
    await provisioner.provision({ token: "good-token", accountId: "acct1", workerCode: CODE, schemaSql: SCHEMA, installTokenHash: "h", masterKeyB64: "bQ==" });
  } catch (e) { err = e; }
  assert.ok(err instanceof ProvisioningError);
  assert.equal(err.step, "apply_schema");
  assert.deepEqual(err.completed, ["verify_token", "create_d1", "create_queue"]);
  fake.failSchema = false;
  const result = await provisioner.provision({
    token: "good-token", accountId: "acct1", workerCode: CODE, schemaSql: SCHEMA,
    installTokenHash: "h", masterKeyB64: "bQ==",
  });
  assert.equal(result.databaseId, "db-1");
  assert.equal(fake.dbs.length, 1);
  assert.equal(fake.queues.length, 1);
});

test("provisioning: teardown removes worker, queue, and database", async () => {
  const fake = new FakeCloudflare();
  const provisioner = createCloudflareProvisioner({ fetchFn: (u, o) => fake.fetch(u, o) });
  await provisioner.provision({ token: "good-token", accountId: "acct1", workerCode: CODE, schemaSql: SCHEMA, installTokenHash: "h", masterKeyB64: "bQ==" });
  const res = await provisioner.teardown({ token: "good-token", accountId: "acct1" });
  assert.deepEqual(res.errors, []);
  assert.ok(res.deleted.includes("worker") && res.deleted.includes("queue") && res.deleted.includes("d1"));
  assert.equal(fake.scripts.size, 0);
  assert.equal(fake.dbs.length, 0);
  assert.equal(fake.queues.length, 0);
});

test("bundle: single-file dist worker imports and answers health", async () => {
  const bundleUrl = new URL("../worker-cloudflare/dist/worker.js", import.meta.url);
  const src = readFileSync(bundleUrl, "utf8");
  assert.ok(!src.includes("node:crypto"), "bundle must not depend on Node APIs");
  const mod = await import(bundleUrl.href + "?t=" + Date.now());
  const res = await mod.default.fetch(new Request("http://x/health"), { MEMORY_STORE: new InMemoryStore() });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).adapter, "cloudflare");
});

test("cloud client: merge unions versions/executions, newer head wins, conflicts counted", () => {
  const localDb = {
    workflows: [{ id: "w1", name: "Local", headVersionId: "v1", updatedAt: "2026-01-01T00:00:00.000Z" }],
    versions: [{ id: "v1", workflowId: "w1", hash: "h1", graph: {} }],
    executions: [{ id: "e1", version: 1, status: "queued" }],
  };
  const cloud = {
    workflows: [
      { id: "w1", name: "CloudName", headVersionId: "v2", updatedAt: "2026-02-01T00:00:00.000Z" },
      { id: "w2", name: "Other", headVersionId: "v9", updatedAt: "2026-02-01T00:00:00.000Z" },
    ],
    versionsByWorkflow: {
      w1: [
        { id: "v2", workflowId: "w1", hash: "h2", graph: {} },
        { id: "v1", workflowId: "w1", hash: "DIFFERENT", graph: {} },
      ],
      w2: [{ id: "v9", workflowId: "w2", hash: "h9", graph: {} }],
    },
    executions: [
      { id: "e1", version: 3, status: "succeeded" },
      { id: "e2", version: 1, status: "queued" },
    ],
  };
  const { db, stats } = FCCloudClient.mergeCloudIntoLocal(localDb, cloud);
  assert.equal(db.workflows.find((w) => w.id === "w1").headVersionId, "v2");
  assert.equal(db.versions.length, 3); // v1 local kept, v2+v9 added, conflicting v1 skipped
  assert.equal(stats.conflicts, 1);
  assert.equal(db.executions.find((e) => e.id === "e1").version, 3);
  assert.equal(db.executions.length, 2);
});

test("cloud client: publishAndRun integrates with the real worker handlers", async () => {
  const env = {
    DB: new FakeD1(),
    TASK_QUEUE: { messages: [], async send(m) { this.messages.push(m); } },
    INSTALL_TOKEN_HASH: await sha256HexNode("install-secret"),
  };
  const fetchFn = async (url, init = {}) => {
    const u = new URL(url);
    const res = await worker.fetch(new Request("https://worker.example" + u.pathname, {
      method: init.method || "GET", headers: init.headers || {}, body: init.body,
    }), env);
    if (u.pathname.includes("/executions") && (init.method || "GET") === "POST") {
      const msgs = env.TASK_QUEUE.messages.splice(0);
      if (msgs.length) await worker.queue({ messages: msgs.map((body) => ({ body, ack() {} })) }, env);
    }
    return res;
  };
  const storage = { _m: new Map(), getItem(k) { return this._m.get(k) || null; }, setItem(k, v) { this._m.set(k, String(v)); }, removeItem(k) { this._m.delete(k); } };
  const secrets = new Map();
  const secureStore = {
    async setSecret({ key, value }) { secrets.set(key, value); return { ok: true }; },
    async getSecret({ key }) { return { value: secrets.get(key) || null }; },
    async deleteSecret({ key }) { secrets.delete(key); return { ok: true }; },
  };
  const client = FCCloudClient.createCloudClient({ storage, secureStore, fetchFn });
  await client.setSecret("installToken", "install-secret");
  client.saveConfig({ endpoint: "https://worker.example", accountId: "acct1", scriptName: "freelancer-ledger-agent" });
  const graph = {
    name: "greet",
    nodes: [
      { id: "t", type: "trigger.manual", typeVersion: 1, parameters: {} },
      { id: "s", type: "flow.set", typeVersion: 1, parameters: { assignments: { greeting: "'hello'" } } },
    ],
    connections: { t: { main: [[{ node: "s", type: "main", index: 0 }]] } },
  };
  const hash = await sha256HexNode(stableStringify(graph));
  const localDb = {
    workflows: [{ id: "wf_local1", name: "greet", headVersionId: "ver_local1", createdAt: "2026-12-09T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z" }],
    versions: [{ id: "ver_local1", workflowId: "wf_local1", author: "user", label: null, graph, hash, createdAt: "2026-12-09T00:00:00.000Z" }],
    executions: [],
  };
  const done = await client.publishAndRun({
    localDb, workflowId: "wf_local1", graph, label: "Builder test run",
    sleepFn: async () => {},
  });
  assert.equal(done.status, "succeeded");
  assert.equal(done.state.vars.greeting, "hello");
  assert.ok(!JSON.stringify(done).includes("install-secret"));
});

test("cloud client: secure store is required for tokens", async () => {
  const storage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  const client = FCCloudClient.createCloudClient({ storage, secureStore: null, fetchFn: async () => { throw new Error("no net"); } });
  await assert.rejects(() => client.setSecret("installToken", "x"), /secure store unavailable/);
  assert.equal(await client.getSecret("installToken"), null);
});

test("android secure store: Keystore-backed, no logging of secrets", () => {
  const java = readFileSync(new URL("../../android/app/src/main/java/com/freelancerledger/app/NativeSecureStorePlugin.java", import.meta.url), "utf8");
  assert.ok(java.includes("AndroidKeyStore"));
  assert.ok(java.includes("AES/GCM/NoPadding"));
  assert.ok(!java.includes("android.util.Log"), "no log calls in secure store plugin");
  const main = readFileSync(new URL("../../android/app/src/main/java/com/freelancerledger/app/MainActivity.java", import.meta.url), "utf8");
  assert.ok(main.includes("registerPlugin(NativeSecureStorePlugin.class)"));
});

test("provisioning: splitSqlStatements ignores comment-only chunks", () => {
  const stmts = splitSqlStatements("-- comment; with semicolon\nCREATE TABLE a (x);\n-- another\nCREATE TABLE b (y);\n");
  assert.ok(stmts.length >= 2);
  assert.ok(stmts.every((s) => s.includes("CREATE TABLE")));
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
console.log("\n" + passed + "/" + tests.length + " phase4-cloud tests passed");
if (failures.length) { console.error("FAILED: " + failures.join(", ")); process.exit(1); }
