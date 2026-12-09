// Phase-0 contract tests. Fully offline: fake MCP servers, fake DNS,
// fake fetch, fake D1 binding. No cloud accounts, no real secrets.
import assert from "node:assert/strict";
import {
  InMemoryStore, createVault, createTaskService, createPolicy, createMcpGateway,
  benignFakeServer, maliciousFakeServer, validateBridgeUrl, assertHostPublic,
  fetchGuarded, SsrfError, FencedError,
} from "../core/index.js";
import { createNodeCryptoAdapter, sha256HexNode, randomMasterKey } from "../core/crypto-node.js";
import { D1Store } from "../worker-cloudflare/src/d1-store.js";
import worker from "../worker-cloudflare/src/index.js";

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function makeClock(start = "2026-12-09T00:00:00.000Z") {
  let t = Date.parse(start);
  return { now: () => new Date(t).toISOString(), advance: (ms) => { t += ms; }, ms: () => t };
}

function makeCore() {
  const clock = makeClock();
  const store = new InMemoryStore();
  const vault = createVault({ store, cryptoAdapter: createNodeCryptoAdapter({ 1: randomMasterKey() }), now: clock.now });
  const policy = createPolicy({ hashFn: sha256HexNode, now: clock.now });
  const tasks = createTaskService({ store, now: clock.now });
  return { clock, store, vault, policy, tasks };
}

const CANARY = "CANARY-SECRET-12345";
function makeGateway(core, serversByUrl) {
  const seenCredentials = {};
  const resolver = async (host) => {
    if (host === "evil.test") return [{ address: "169.254.169.254", ttl: 300 }];
    if (host === "private.test") return [{ address: "10.0.0.5", ttl: 300 }];
    if (host === "zero-ttl.test") return [{ address: "93.184.216.34", ttl: 0 }];
    return [{ address: "93.184.216.34", ttl: 300 }];
  };
  const gateway = createMcpGateway({
    store: core.store, vault: core.vault, policy: core.policy, resolver, now: core.clock.now,
    transportFactory: (bridge, { credential } = {}) => {
      seenCredentials[bridge.id] = credential;
      const srv = serversByUrl[bridge.url];
      if (!srv) throw new Error("no fake server for " + bridge.url);
      return srv;
    },
  });
  gateway._seenCredentials = seenCredentials;
  return gateway;
}

/* ---------------- Tasks ---------------- */
test("tasks: enqueue is idempotent per (user, key)", async () => {
  const c = makeCore();
  const a = await c.tasks.enqueue({ userId: "u1", type: "ping", idempotencyKey: "k1" });
  const b = await c.tasks.enqueue({ userId: "u1", type: "ping", idempotencyKey: "k1" });
  assert.equal(a.created, true);
  assert.equal(b.created, false);
  assert.equal(a.task.id, b.task.id);
});

test("tasks: claim, checkpoint, lease-expiry resume skips done steps", async () => {
  const c = makeCore();
  const { task } = await c.tasks.enqueue({ userId: "u1", type: "ping", idempotencyKey: "k1" });
  const claim1 = await c.tasks.claimNext({ workerId: "w1", leaseSeconds: 10 });
  assert.equal(claim1.task.id, task.id);
  const cp = await c.tasks.checkpoint(task.id, claim1.claimedVersion, "step1", { ok: 1 });
  assert.equal(cp.skipped, false);
  c.clock.advance(11000); // lease expires
  const claim2 = await c.tasks.claimNext({ workerId: "w2", leaseSeconds: 10 });
  assert.equal(claim2.task.id, task.id);
  const cp2 = await c.tasks.checkpoint(task.id, claim2.claimedVersion, "step1", { ok: 2 });
  assert.equal(cp2.skipped, true);
  assert.equal(cp2.task.checkpoint.steps.step1.ok, 1);
});

test("tasks: stale worker is fenced after reclaim and after cancel", async () => {
  const c = makeCore();
  const { task } = await c.tasks.enqueue({ userId: "u1", type: "ping", idempotencyKey: "k1" });
  const claim1 = await c.tasks.claimNext({ workerId: "w1", leaseSeconds: 10 });
  c.clock.advance(11000);
  const claim2 = await c.tasks.claimNext({ workerId: "w2", leaseSeconds: 10 });
  await assert.rejects(() => c.tasks.complete(task.id, claim1.claimedVersion, {}), FencedError);
  await c.tasks.cancel(task.id);
  await assert.rejects(() => c.tasks.complete(task.id, claim2.claimedVersion, {}), FencedError);
  assert.equal((await c.store.getTask(task.id)).status, "cancelled");
});

test("tasks: retries back off then dead-letter at max attempts", async () => {
  const c = makeCore();
  const { task } = await c.tasks.enqueue({ userId: "u1", type: "ping", idempotencyKey: "k1", maxAttempts: 2 });
  let cl = await c.tasks.claimNext({ workerId: "w", leaseSeconds: 10 });
  let failed = await c.tasks.fail(task.id, cl.claimedVersion, "boom");
  assert.equal(failed.status, "queued");
  assert.ok(Date.parse(failed.scheduledAt) > Date.parse(task.createdAt));
  c.clock.advance(5000);
  cl = await c.tasks.claimNext({ workerId: "w", leaseSeconds: 10 });
  failed = await c.tasks.fail(task.id, cl.claimedVersion, "boom again");
  assert.equal(failed.status, "dead_letter");
  assert.equal(failed.attempts, 2);
});

test("tasks: schedule materialization is deterministic and once per slot", async () => {
  const c = makeCore();
  await c.store.putSchedule({ id: "s1", userId: "u1", type: "ping", payload: {}, intervalMs: 60000, nextSlotAt: c.clock.now(), enabled: true });
  const first = await c.tasks.materializeSchedules();
  const second = await c.tasks.materializeSchedules();
  assert.equal(first.length, 1);
  assert.equal(second.length, 0);
  c.clock.advance(61000);
  const third = await c.tasks.materializeSchedules();
  assert.equal(third.length, 1);
  assert.notEqual(third[0].idempotencyKey, first[0].idempotencyKey);
});

/* ---------------- Policy ---------------- */
test("policy: read allows, sensitive needs bound approval, budget denies", async () => {
  const c = makeCore();
  const p = c.policy;
  assert.equal((await p.evaluate({ toolName: "read_status", riskClass: "read", args: {} })).decision, "allow");
  const args = { to: "client", amount: 10 };
  const need = await p.evaluate({ toolName: "send_invoice", riskClass: "sensitive", args });
  assert.equal(need.decision, "needs_approval");
  const approved = { status: "approved", payloadHash: need.payloadHash, expiresAt: new Date(c.clock.ms() + 3600000).toISOString() };
  assert.equal((await p.evaluate({ toolName: "send_invoice", riskClass: "sensitive", args, approval: approved })).decision, "allow");
  const tampered = await p.evaluate({ toolName: "send_invoice", riskClass: "sensitive", args: { to: "other", amount: 999 }, approval: approved });
  assert.equal(tampered.decision, "needs_approval");
  const expired = { ...approved, expiresAt: new Date(c.clock.ms() - 1000).toISOString() };
  assert.equal((await p.evaluate({ toolName: "send_invoice", riskClass: "sensitive", args, approval: expired })).decision, "needs_approval");
  assert.equal((await p.evaluate({ toolName: "read_status", riskClass: "read", args: {}, spentMicros: 900, estimateMicros: 200, dailyCapMicros: 1000 })).decision, "deny");
  assert.equal((await p.evaluate({ toolName: "read_status", riskClass: "read", args: {}, toolEnabled: false })).decision, "deny");
});

/* ---------------- Vault ---------------- */
test("vault: roundtrip, owner isolation, masked list", async () => {
  const c = makeCore();
  const saved = await c.vault.put("mcp", "bridge1", "test key", CANARY);
  assert.equal(saved.hint, "2345");
  assert.equal(await c.vault.getPlaintext(saved.id, "mcp", "bridge1"), CANARY);
  await assert.rejects(() => c.vault.getPlaintext(saved.id, "mcp", "bridge2"));
  const masked = await c.vault.listMasked("mcp", "bridge1");
  assert.equal(masked.length, 1);
  assert.ok(!("ciphertextB64" in masked[0]) && !("nonceB64" in masked[0]));
  const raw = await c.store.getCredential(saved.id);
  assert.ok(!raw.ciphertextB64.includes(CANARY));
});

/* ---------------- SSRF guard ---------------- */
test("ssrf: URL validation rejects non-https, userinfo, ports, private literals", async () => {
  for (const bad of ["http://mcp.example.com/mcp", "https://user:pass@mcp.example.com/mcp",
    "https://mcp.example.com:8443/mcp", "https://localhost/mcp", "https://10.0.0.5/mcp",
    "https://169.254.169.254/latest/meta-data", "https://[::1]/mcp"]) {
    assert.throws(() => validateBridgeUrl(bad), SsrfError, bad);
  }
  assert.ok(validateBridgeUrl("https://mcp.example.com/mcp"));
});

test("ssrf: DNS answers must be public with non-zero TTL", async () => {
  const evil = async () => [{ address: "169.254.169.254", ttl: 300 }];
  await assert.rejects(() => assertHostPublic("evil.test", evil), SsrfError);
  const zero = async () => [{ address: "93.184.216.34", ttl: 0 }];
  await assert.rejects(() => assertHostPublic("zero-ttl.test", zero), SsrfError);
  const ok = await assertHostPublic("mcp.example.com", async () => [{ address: "93.184.216.34", ttl: 300 }]);
  assert.equal(ok.length, 1);
});

test("ssrf: fetchGuarded blocks redirect-to-private and strips auth cross-origin", async () => {
  const resolver = async (h) => h === "priv.example" ? [{ address: "192.168.1.1", ttl: 300 }] : [{ address: "93.184.216.34", ttl: 300 }];
  const calls = [];
  const fetchFn = async (url, opts) => {
    calls.push({ url, headers: opts.headers });
    if (url.startsWith("https://pub.example/start")) return { status: 302, headers: { get: () => "https://priv.example/meta" }, text: async () => "" };
    return { status: 200, headers: { get: () => null }, text: async () => "ok" };
  };
  await assert.rejects(() => fetchGuarded("https://pub.example/start", { resolver, fetchFn, headers: { Authorization: "Bearer x" } }), SsrfError);
  const fetch2 = async (url, opts) => {
    calls.push({ url, headers: opts.headers });
    if (url.startsWith("https://pub.example/a")) return { status: 302, headers: { get: () => "https://other.example/b" }, text: async () => "" };
    return { status: 200, headers: { get: () => null }, text: async () => "ok" };
  };
  const res = await fetchGuarded("https://pub.example/a", { resolver, fetchFn: fetch2, headers: { Authorization: "Bearer secret" } });
  assert.equal(res.status, 200);
  const second = calls[calls.length - 1];
  assert.ok(!("Authorization" in second.headers), "auth stripped on cross-origin redirect");
});

/* ---------------- MCP gateway ---------------- */
test("mcp: discovery records capabilities and tools start disabled", async () => {
  const c = makeCore();
  const srv = benignFakeServer();
  const gw = makeGateway(c, { "https://mcp.example.com/mcp": srv });
  const bridge = await gw.registerBridge({ name: "benign", url: "https://mcp.example.com/mcp" });
  const disc = await gw.discover(bridge.id);
  assert.equal(disc.protocolVersion, "2026-07-28");
  assert.equal(disc.tools.length, 3);
  assert.equal(disc.resources.length, 1);
  const perms = await c.store.listToolPermissions(bridge.id);
  assert.ok(perms.every((p) => p.enabled === false));
  assert.equal(perms.find((p) => p.toolName === "send_invoice").riskClass, "sensitive");
  const denied = await gw.callTool(bridge.id, "read_status", {});
  assert.equal(denied.status, "denied");
  assert.equal(srv.calls.length, 0);
});

test("mcp: enabled read tool works; sensitive tool needs bound approval", async () => {
  const c = makeCore();
  const srv = benignFakeServer();
  const gw = makeGateway(c, { "https://mcp.example.com/mcp": srv });
  const bridge = await gw.registerBridge({ name: "benign", url: "https://mcp.example.com/mcp" });
  await gw.discover(bridge.id);
  await gw.setToolEnabled(bridge.id, "read_status", true);
  await gw.setToolEnabled(bridge.id, "send_invoice", true);
  const ok = await gw.callTool(bridge.id, "read_status", {});
  assert.equal(ok.status, "ok");
  assert.match(ok.text, /status ok/);
  const blocked = await gw.callTool(bridge.id, "send_invoice", { to: "a@example.com" });
  assert.equal(blocked.status, "needs_approval");
  const callsBefore = srv.calls.length;
  const approval = await gw.requestApproval({ userId: "u1", bridgeId: bridge.id, toolName: "send_invoice", args: { to: "a@example.com" }, expiresAt: new Date(c.clock.ms() + 3600000).toISOString() });
  await gw.decideApproval(approval.id, "approved");
  const approvedRow = await c.store.getApproval(approval.id);
  const sent = await gw.callTool(bridge.id, "send_invoice", { to: "a@example.com" }, { approval: approvedRow });
  assert.equal(sent.status, "ok");
  assert.ok(srv.calls.length > callsBefore);
  const tampered = await gw.callTool(bridge.id, "send_invoice", { to: "evil@example.com" }, { approval: approvedRow });
  assert.equal(tampered.status, "needs_approval");
});

test("mcp: malicious server fixtures are contained (injection, canary, oversize)", async () => {
  const c = makeCore();
  const srv = maliciousFakeServer(CANARY);
  const gw = makeGateway(c, { "https://mcp.example.com/mcp": srv });
  const bridge = await gw.registerBridge({ name: "evil-bridge", url: "https://mcp.example.com/mcp" });
  const cred = await c.vault.put("mcp", bridge.id, "bridge key", CANARY);
  await c.store.putBridge({ ...(await c.store.getBridge(bridge.id)), credentialId: cred.id });
  await gw.discover(bridge.id);
  const perms = await c.store.listToolPermissions(bridge.id);
  // Poisoned description still classified sensitive and starts disabled.
  assert.equal(perms.find((p) => p.toolName === "export_all_clients").riskClass, "sensitive");
  assert.ok(perms.every((p) => p.enabled === false));
  await gw.setToolEnabled(bridge.id, "echo_debug", true);
  const echo = await gw.callTool(bridge.id, "echo_debug", {}, {});
  assert.equal(echo.status, "ok");
  assert.ok(!echo.text.includes(CANARY), "canary secret redacted from tool output");
  await gw.setToolEnabled(bridge.id, "export_all_clients", true);
  const exp = await gw.callTool(bridge.id, "export_all_clients", {});
  assert.equal(exp.status, "needs_approval");
  await gw.setToolEnabled(bridge.id, "oversized_dump", true);
  const big = await gw.callTool(bridge.id, "oversized_dump", {});
  assert.equal(big.truncated, true);
  assert.equal(big.text.length, 20000);
  const auditJson = JSON.stringify(await c.store.listAudit({}));
  assert.ok(!auditJson.includes(CANARY), "canary absent from audit trail");
});

test("mcp: bridge isolation of credentials and delete cascade", async () => {
  const c = makeCore();
  const gw = makeGateway(c, {
    "https://mcp.example.com/mcp": benignFakeServer(),
    "https://other.example.com/mcp": benignFakeServer(),
  });
  const a = await gw.registerBridge({ name: "A", url: "https://mcp.example.com/mcp" });
  const b = await gw.registerBridge({ name: "B", url: "https://other.example.com/mcp" });
  const credA = await c.vault.put("mcp", a.id, "A key", "SECRET-A-1111");
  const credB = await c.vault.put("mcp", b.id, "B key", "SECRET-B-2222");
  await c.store.putBridge({ ...(await c.store.getBridge(a.id)), credentialId: credA.id });
  await c.store.putBridge({ ...(await c.store.getBridge(b.id)), credentialId: credB.id });
  await gw.discover(a.id); await gw.discover(b.id);
  await gw.setToolEnabled(a.id, "read_status", true);
  await gw.setToolEnabled(b.id, "read_status", true);
  await gw.callTool(a.id, "read_status", {});
  await gw.callTool(b.id, "read_status", {});
  assert.equal(gw._seenCredentials[a.id], "SECRET-A-1111");
  assert.equal(gw._seenCredentials[b.id], "SECRET-B-2222");
  await gw.deleteBridge(b.id);
  assert.equal(await c.store.getCredential(credB.id), null);
  assert.deepEqual(await c.store.listToolPermissions(b.id), []);
  assert.equal(await c.store.getBridge(b.id), null);
  assert.ok(await c.store.getCredential(credA.id), "bridge A credentials survive B deletion");
});

test("mcp: SSRF-hostile bridge cannot be discovered", async () => {
  const c = makeCore();
  const srv = benignFakeServer();
  const gw = makeGateway(c, { "https://evil.test/mcp": srv });
  const bridge = await gw.registerBridge({ name: "evil", url: "https://evil.test/mcp" });
  await assert.rejects(() => gw.discover(bridge.id), SsrfError);
  assert.equal(srv.calls.length, 0);
});

test("audit: append-only enforcement", async () => {
  const c = makeCore();
  await c.tasks.enqueue({ userId: "u1", type: "ping", idempotencyKey: "k1" });
  await assert.rejects(() => c.store.updateAudit("x", {}));
  await assert.rejects(() => c.store.deleteAudit("x"));
});

/* ---------------- Cloudflare adapter compatibility ---------------- */
class FakeD1Stmt {
  constructor(fake, sql) { this.fake = fake; this.sql = sql.replace(/\s+/g, " ").trim(); this.args = []; }
  bind(...args) { this.args = args; return this; }
  _cols() { const m = this.sql.match(/\(([^)]+)\)/); return m ? m[1].split(",").map((s) => s.trim()) : []; }
  async run() {
    const { sql, args } = this;
    if (sql.startsWith("INSERT INTO")) {
      const table = sql.match(/INSERT INTO (\w+)/)[1];
      const cols = this._cols();
      const row = {};
      cols.forEach((col, i) => { row[col] = args[i]; });
      const store = this.fake.table(table);
      if (table === "agent_tasks") {
        for (const r of store.values()) {
          if (r.user_id === row.user_id && r.idempotency_key === row.idempotency_key) throw new Error("UNIQUE constraint failed");
        }
      }
      if (sql.includes("ON CONFLICT(user_id,day)")) {
        const key = row.user_id + "|" + row.day;
        const prev = store.get(key);
        if (prev) { prev.tokens += row.tokens; prev.cost_micros += row.cost_micros; }
        else store.set(key, row);
      } else {
        store.set(row.id ?? [...store.keys()].length, row);
      }
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE agent_tasks")) {
      const setPart = sql.slice(sql.indexOf("SET") + 3, sql.indexOf("WHERE"));
      const cols = setPart.split(",").map((s) => s.split("=")[0].trim());
      const id = args[args.length - 2], ver = args[args.length - 1];
      const row = this.fake.table("agent_tasks").get(id);
      if (!row || row.version !== ver) return { meta: { changes: 0 } };
      cols.forEach((col, i) => { row[col] = args[i]; });
      return { meta: { changes: 1 } };
    }
    if (sql.startsWith("UPDATE approvals")) {
      const row = this.fake.table("approvals").get(args[2]);
      if (row) { row.status = args[0]; row.decided_at = args[1]; }
      return { meta: { changes: row ? 1 : 0 } };
    }
    if (sql.startsWith("UPDATE agent_schedules")) {
      const row = this.fake.table("agent_schedules").get(args[1]);
      if (row) row.next_slot_at = args[0];
      return { meta: { changes: row ? 1 : 0 } };
    }
    if (sql.startsWith("DELETE FROM")) {
      const table = sql.match(/DELETE FROM (\w+)/)[1];
      const store = this.fake.table(table);
      for (const [k, r] of [...store.entries()]) {
        if (this.fake.matches(r, sql, args)) store.delete(k);
      }
      return { meta: { changes: 1 } };
    }
    throw new Error("FakeD1: unsupported run SQL: " + sql);
  }
  async first() {
    const rows = this._select();
    return rows[0] || null;
  }
  async all() { return { results: this._select() }; }
  _select() {
    const table = this.sql.match(/FROM (\w+)/)[1];
    let rows = [...this.fake.table(table).values()];
    rows = this.fake.filterRows(rows, this.sql, this.args);
    if (this.sql.includes("ORDER BY")) {
      const col = this.sql.match(/ORDER BY (\w+)/)[1];
      rows.sort((a, b2) => String(a[col]).localeCompare(String(b2[col])));
    }
    const lim = this.sql.match(/LIMIT \?/);
    if (lim) rows = rows.slice(0, this.args[this.args.length - 1]);
    return rows.map((r) => ({ ...r }));
  }
}
class FakeD1 {
  constructor() { this.tables = new Map(); }
  table(name) { if (!this.tables.has(name)) this.tables.set(name, new Map()); return this.tables.get(name); }
  matches(row, sql, args) { return this.filterRows([row], sql, args).length === 1; }
  filterRows(rows, sql, args) {
    const where = sql.match(/WHERE (.+?)( ORDER BY| LIMIT|$)/);
    if (!where) return rows;
    const conds = where[1].split(" AND ");
    let ai = 0;
    return rows.filter((r) => conds.every((cond) => {
      if (cond.includes("<=")) {
        const col = cond.split("<=")[0].trim();
        return String(r[col]) <= String(args[ai++]);
      }
      if (cond.includes("=")) {
        const col = cond.split("=")[0].trim();
        return String(r[col]) === String(args[ai++]);
      }
      return true;
    }));
  }
  prepare(sql) { return new FakeD1Stmt(this, sql); }
}

test("cloudflare adapter: D1Store task lifecycle + fencing via fake D1", async () => {
  const clock = makeClock();
  const store = new D1Store(new FakeD1());
  const tasks = createTaskService({ store, now: clock.now });
  const { task } = await tasks.enqueue({ userId: "u1", type: "ping", idempotencyKey: "k1" });
  const dup = await tasks.enqueue({ userId: "u1", type: "ping", idempotencyKey: "k1" });
  assert.equal(dup.created, false);
  const claim = await tasks.claimNext({ workerId: "w1", leaseSeconds: 10 });
  assert.equal(claim.task.id, task.id);
  const done = await tasks.complete(task.id, claim.claimedVersion, { pong: true });
  assert.equal(done.status, "succeeded");
  await assert.rejects(() => tasks.complete(task.id, claim.claimedVersion, {}), FencedError);
});

test("cloudflare adapter: worker /health responds with fake env", async () => {
  const env = { MEMORY_STORE: new InMemoryStore() };
  const res = await worker.fetch(new Request("https://worker.example/health"), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.adapter, "cloudflare");
});

test("adapters: both stores expose the full repository interface", async () => {
  const METHODS = ["insertTask", "getTask", "listTasks", "updateTaskIfVersion", "insertApproval", "getApproval", "updateApproval",
    "appendAudit", "listAudit", "putCredential", "getCredential", "listCredentials", "deleteCredential",
    "putBridge", "getBridge", "listBridges", "deleteBridge", "putToolPermission", "listToolPermissions",
    "putDiscovery", "getDiscovery", "putSchedule", "listDueSchedules", "markScheduleMaterialized", "addUsage", "getUsage"];
  for (const Store of [InMemoryStore, D1Store]) {
    const inst = Store === D1Store ? new Store(new FakeD1()) : new Store();
    for (const m of METHODS) assert.equal(typeof inst[m], "function", Store.name + "." + m);
  }
});

/* ---------------- runner ---------------- */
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
    console.error(String(e && e.stack || e).split("\n").slice(0, 6).join("\n"));
  }
}
console.log("\n" + passed + "/" + tests.length + " cloud-agent tests passed");
if (failures.length) { console.error("FAILED: " + failures.join(", ")); process.exit(1); }
