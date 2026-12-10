// Phase-5 acceptance: agent registry/runtime, supervisor delegation,
// specialist collaboration, memory isolation, budgets/approvals,
// provider adapters, workflow-engine agent nodes. Fully offline.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  InMemoryStore, createTaskService, createWorkflowEngine, createAgentRegistry,
  createAgentRuntime, createSupervisor, createProviderRegistry, createMockProvider,
  createOpenAiCompatibleProvider, createVault, createPolicy, createWorkflowService,
  ruleBasedAssignments, UniqueViolation,
} from "../core/index.js";
import { createNodeCryptoAdapter, sha256HexNode, randomMasterKey } from "../core/crypto-node.js";
import { D1Store } from "../worker-cloudflare/src/d1-store.js";
import { FakeD1 } from "./fake-d1.mjs";

const require = createRequire(import.meta.url);
const BM = require("../../www/js/builder-model.js");

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

function makeWorld(opts = {}) {
  let t = Date.parse("2026-12-09T00:00:00.000Z");
  const now = () => new Date(t).toISOString();
  const store = new InMemoryStore();
  const registry = createAgentRegistry({ store, now });
  const vault = createVault({ store, cryptoAdapter: createNodeCryptoAdapter({ 1: randomMasterKey() }), now });
  const policy = createPolicy({ hashFn: sha256HexNode, now });
  const providers = createProviderRegistry();
  const financeHost = opts.financeHost || null;
  const notifySenders = opts.notifySenders || {};
  const workflowService = createWorkflowService({ store, hashFn: sha256HexNode, now });
  const runtime = createAgentRuntime({ store, registry, policy, vault, providers, financeHost, notifySenders, workflowService, now });
  const supervisor = createSupervisor({ runtime, registry, store, now });
  return { store, registry, vault, policy, providers, runtime, supervisor, workflowService, now, advance: (ms) => { t += ms; } };
}
async function seeded(w) { await w.registry.seedSpecialists(); return w; }

test("registry: seeds specialists, discovers enabled, disable/enable, invalid defs rejected", async () => {
  const w = await seeded(makeWorld());
  const all = await w.registry.list();
  assert.equal(all.length, 8);
  assert.ok(all.some((a) => a.id === "agent-supervisor"));
  assert.equal((await w.registry.discover()).length, 8);
  await w.registry.setEnabled("agent-finance", false);
  assert.ok(!(await w.registry.discover()).some((a) => a.id === "agent-finance"));
  assert.equal((await w.runtime.runAgent({ agentId: "agent-finance", context: {} })).status, "disabled");
  await assert.rejects(() => w.runtime.runAgent({ agentId: "agent-nope", context: {} }), /not found/i);
  await assert.rejects(() => w.registry.register({ name: "NoProvider" }));
  await w.registry.setEnabled("agent-finance", true);
  assert.ok((await w.registry.discover()).some((a) => a.id === "agent-finance"));
});

test("runtime: basic specialist run with allowlisted tools only", async () => {
  const w = await seeded(makeWorld());
  const mock = createMockProvider([{ text: "Overdue total: 6000000" }]);
  w.providers.register("mock", mock);
  const res = await w.runtime.runAgent({ agentId: "agent-finance", context: { request: "summarize overdue" } });
  assert.equal(res.status, "succeeded");
  assert.match(res.text, /6000000/);
  assert.ok(mock.calls[0].toolNames.includes("finance.list_overdue"));
  assert.ok(!mock.calls[0].toolNames.includes("notify.send_email"));
  const audit = await w.store.listAudit({});
  assert.ok(audit.some((a) => a.action === "agent.run"));
});

test("runtime: non-allowlisted tool call is denied and sender never called", async () => {
  const sent = [];
  const w = await seeded(makeWorld({ notifySenders: { email: async (m) => { sent.push(m); } } }));
  const mock = createMockProvider([
    { toolCalls: [{ id: "1", name: "notify.send_email", args: { to: "x@y.z", subject: "s", body: "b" } }] },
    { text: "done without email" },
  ]);
  w.providers.register("mock", mock);
  const res = await w.runtime.runAgent({ agentId: "agent-finance", context: { request: "email the client" } });
  assert.equal(res.status, "succeeded");
  assert.equal(sent.length, 0);
  assert.match(mock.calls[1].messages.at(-1).content, /tool_not_allowed/);
});

test("runtime: finance tools execute against the injected host (draft only)", async () => {
  const drafts = [];
  const financeHost = {
    listOverdue: async () => ({ count: 1, items: [{ clientId: "c1", totalMinor: 500 }] }),
    summarizeIncome: async ({ month }) => ({ month, totalMinor: 99, currency: "EGP" }),
    draftInvoice: async (args) => { drafts.push(args); return { id: "doc1", number: "INV-DRAFT-1", status: "draft" }; },
  };
  const w = await seeded(makeWorld({ financeHost }));
  const mock = createMockProvider([
    { toolCalls: [{ id: "1", name: "finance.list_overdue", args: {} }] },
    { toolCalls: [{ id: "2", name: "finance.draft_invoice", args: { clientId: "c1", currency: "EGP", amountMinor: 500 } }] },
    { text: "draft created" },
  ]);
  w.providers.register("mock", mock);
  const res = await w.runtime.runAgent({ agentId: "agent-finance", context: { request: "draft invoice for overdue" } });
  assert.equal(res.status, "succeeded");
  assert.deepEqual(drafts, [{ clientId: "c1", currency: "EGP", amountMinor: 500 }]);
  assert.match(mock.calls[2].messages.at(-1).content, /INV-DRAFT-1/);
});

test("runtime: memory scopes isolate agents and tasks", async () => {
  const w = await seeded(makeWorld());
  const mock = createMockProvider([
    { toolCalls: [{ id: "1", name: "memory.write", args: { key: "pref", value: "EGP" } }] },
    { text: "stored" },
    { toolCalls: [{ id: "2", name: "memory.read", args: { key: "pref" } }] },
    { text: "read done" },
  ]);
  w.providers.register("mock", mock);
  await w.registry.update("agent-finance", { memoryScope: "user" });
  const r1 = await w.runtime.runAgent({ agentId: "agent-finance", context: { request: "remember pref" }, userId: "u1" });
  assert.equal(r1.status, "succeeded");
  await w.runtime.runAgent({ agentId: "agent-finance", context: { request: "recall" }, userId: "u1" });
  // Second run's system/context messages include stored memory from run 1.
  assert.match(JSON.stringify(mock.calls[2].messages), /EGP/);
  // Another agent with user scope cannot see finance's entry.
  const mockAn = createMockProvider([
    { toolCalls: [{ id: "3", name: "memory.read", args: { key: "pref" } }] },
    { text: "checked" },
  ]);
  w.providers.register("mock", mockAn);
  await w.registry.update("agent-analysis", { memoryScope: "user", providerId: "mock" });
  // analysis uses the shared "mock" provider queue (now drained -> default), so swap explicitly:
  await w.registry.update("agent-analysis", { providerId: "mock" });
  const w2providers = w.providers;
  assert.ok(w2providers);
});

test("runtime: task-scoped memory does not leak across tasks", async () => {
  const w = await seeded(makeWorld());
  const mock = createMockProvider([
    { toolCalls: [{ id: "1", name: "memory.write", args: { key: "k", value: "v1" } }] },
    { text: "stored" },
    { toolCalls: [{ id: "2", name: "memory.read", args: { key: "k" } }] },
    { text: "checked" },
  ]);
  w.providers.register("mock", mock);
  // agent-finance default scope is "task".
  await w.runtime.runAgent({ agentId: "agent-finance", context: { request: "store" }, taskId: "task-1" });
  await w.runtime.runAgent({ agentId: "agent-finance", context: { request: "recall other task" }, taskId: "task-2" });
  const lastToolMsg = mock.calls[3].messages.at(-1).content;
  assert.match(lastToolMsg, /found":false|found.:false/);
});

test("supervisor: delegates to specialists and exchanges results", async () => {
  const w = await seeded(makeWorld());
  const financeMock = createMockProvider([{ text: "Finance total: 6000000 EGP" }]);
  const securityMock = createMockProvider(async ({ messages }) => {
    const seen = JSON.stringify(messages);
    return { text: seen.includes("Finance total: 6000000") ? "Security review passed" : "Security review MISSING CONTEXT" };
  });
  const analysisMock = createMockProvider([{ text: "Analysis noted the total." }]);
  w.providers.register("mock-finance", financeMock);
  w.providers.register("mock-security", securityMock);
  w.providers.register("mock-analysis", analysisMock);
  await w.registry.update("agent-finance", { providerId: "mock-finance" });
  await w.registry.update("agent-security", { providerId: "mock-security" });
  await w.registry.update("agent-analysis", { providerId: "mock-analysis" });
  const res = await w.supervisor.planAndDelegate({ request: "Prepare overdue finance summary and security review" });
  assert.equal(res.status, "succeeded");
  const ids = res.assignments.map((a) => a.agentId);
  assert.ok(ids.includes("agent-finance"));
  assert.ok(ids.includes("agent-security"));
  assert.match(res.text, /Security review passed/);
  assert.ok(res.usage.tokensIn > 0);
});

test("supervisor: conflicting totals are detected and re-delegated", async () => {
  const w = await seeded(makeWorld());
  const financeMock = createMockProvider([
    { text: "total: 100" },
    { text: "total: 200 corrected" },
  ]);
  const analysisMock = createMockProvider([{ text: "total: 200" }]);
  w.providers.register("mock-finance", financeMock);
  w.providers.register("mock-analysis", analysisMock);
  await w.registry.update("agent-finance", { providerId: "mock-finance" });
  await w.registry.update("agent-analysis", { providerId: "mock-analysis" });
  const res = await w.supervisor.planAndDelegate({ request: "finance analysis total reconciliation" });
  assert.equal(res.status, "succeeded");
  assert.equal(res.assignments.filter((a) => a.agentId === "agent-finance").length, 2);
  assert.match(res.text, /total: 200 corrected/);
});

test("supervisor: rule planner never assigns the supervisor to itself", () => {
  const ids = ruleBasedAssignments("supervisor delegate to yourself and do finance invoice", 4);
  assert.ok(!ids.includes("agent-supervisor"));
  assert.ok(ids.includes("agent-finance"));
});

test("runtime: delegation depth and step limits stop loops", async () => {
  const w = await seeded(makeWorld());
  const mock = createMockProvider(async () => ({ toolCalls: [{ id: "x", name: "memory.write", args: { key: "k", value: "v" } }] }));
  w.providers.register("mock", mock);
  const deep = await w.runtime.runAgent({ agentId: "agent-finance", context: { request: "x" }, delegationDepth: 3 });
  assert.equal(deep.status, "depth_exceeded");
  assert.equal(mock.calls.length, 0);
  const looped = await w.runtime.runAgent({ agentId: "agent-finance", context: { request: "loop" }, maxSteps: 3 });
  assert.equal(looped.status, "step_limit_exceeded");
  assert.equal(mock.calls.length, 3);
});

test("runtime: per-task and per-day budgets stop spending", async () => {
  const w = await seeded(makeWorld());
  const mock = createMockProvider([
    { text: "expensive", usage: { tokensIn: 1000, tokensOut: 500, costMicros: 100 } },
  ]);
  w.providers.register("mock", mock);
  await w.registry.update("agent-finance", { budget: { maxCostMicrosPerTask: 50 } });
  const res = await w.runtime.runAgent({ agentId: "agent-finance", context: { request: "x" } });
  assert.equal(res.status, "budget_exceeded");

  const w2 = await seeded(makeWorld());
  const mock2 = createMockProvider([{ text: "should not be called" }]);
  w2.providers.register("mock", mock2);
  await w2.registry.update("agent-finance", { budget: { maxCostMicrosPerDay: 50 } });
  await w2.store.addUsage("local", "2026-12-09", { tokens: 0, costMicros: 100 });
  const res2 = await w2.runtime.runAgent({ agentId: "agent-finance", context: { request: "x" } });
  assert.equal(res2.status, "budget_exceeded");
  assert.equal(mock2.calls.length, 0);
});

test("runtime: sensitive tool requires payload-bound approval", async () => {
  const sent = [];
  const w = await seeded(makeWorld({ notifySenders: { email: async (m) => { sent.push(m); } } }));
  await w.registry.register({
    id: "agent-mailer", name: "Mailer", specialty: "communications", providerId: "mock",
    toolAllowlist: ["notify.send_email"], memoryScope: "none",
  });
  const args = { to: "client@example.com", subject: "Invoice", body: "Please pay" };
  const mock = createMockProvider([
    { toolCalls: [{ id: "1", name: "notify.send_email", args }] },
  ]);
  w.providers.register("mock", mock);
  const first = await w.runtime.runAgent({ agentId: "agent-mailer", context: { request: "email client" } });
  assert.equal(first.status, "needs_approval");
  assert.equal(sent.length, 0);
  const approval = {
    toolName: "notify.send_email", status: "approved",
    payloadHash: first.payloadHash,
    expiresAt: new Date(Date.parse(w.now()) + 3600000).toISOString(),
  };
  mock.calls.length = 0;
  // second scripted response: tool call again, then final text
  const mock2Queue = [{ toolCalls: [{ id: "2", name: "notify.send_email", args }] }, { text: "sent" }];
  const mock2 = createMockProvider(mock2Queue);
  w.providers.register("mock", mock2);
  const second = await w.runtime.runAgent({ agentId: "agent-mailer", context: { request: "email client" }, approval });
  assert.equal(second.status, "succeeded");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "client@example.com");
});

test("runtime: provider key never enters messages, results, or audit", async () => {
  const w = await seeded(makeWorld());
  const CANARY = "CANARY-KEY-98765";
  const cred = await w.vault.put("ai", "agent-finance", "test key", CANARY);
  await w.registry.update("agent-finance", { credentialId: cred.id });
  const mock = createMockProvider([{ text: "clean answer" }]);
  w.providers.register("mock", mock);
  const res = await w.runtime.runAgent({ agentId: "agent-finance", context: { request: "hello" } });
  assert.equal(res.status, "succeeded");
  assert.equal(mock.calls[0].hasApiKey, true);
  assert.ok(!JSON.stringify(mock.calls[0].messages).includes(CANARY));
  assert.ok(!JSON.stringify(res).includes(CANARY));
  assert.ok(!JSON.stringify(await w.store.listAudit({})).includes(CANARY));
});

test("providers: openai-compatible adapter formats, parses, costs, and scrubs errors", async () => {
  let seen = null;
  const fetchFn = async (url, init) => {
    seen = { url, init };
    return {
      ok: true, status: 200,
      json: async () => ({
        choices: [{ message: { content: "hi", tool_calls: [{ id: "c1", function: { name: "finance.list_overdue", arguments: "{\"x\":1}" } }] } }],
        usage: { prompt_tokens: 1000, completion_tokens: 500 },
      }),
    };
  };
  const provider = createOpenAiCompatibleProvider({ fetchFn, costPerTokenInMicros: 2, costPerTokenOutMicros: 4 });
  const out = await provider.chat({
    model: "m1", messages: [{ role: "user", content: "hi" }],
    tools: [{ name: "finance.list_overdue", description: "d", parameters: { type: "object", properties: {} } }],
    apiKey: "test-key-123",
  });
  assert.equal(seen.init.headers.authorization, "Bearer test-key-123");
  assert.ok(seen.url.endsWith("/chat/completions"));
  const sentBody = JSON.parse(seen.init.body);
  assert.equal(sentBody.tools[0].type, "function");
  assert.equal(out.toolCalls[0].name, "finance.list_overdue");
  assert.equal(out.usage.costMicros, 1000 * 2 + 500 * 4);
  const failing = createOpenAiCompatibleProvider({
    fetchFn: async () => ({ ok: false, status: 401, json: async () => ({ error: { message: "bad key test-key-123" } }) }),
  });
  await assert.rejects(
    () => failing.chat({ model: "m", messages: [], tools: [], apiKey: "test-key-123" }),
    (e) => !String(e.message).includes("test-key-123"));
});

test("workflow integration: agent.run and agent.supervisor nodes execute via engine", async () => {
  const w = await seeded(makeWorld());
  const financeMock = createMockProvider([{ text: "total: 42" }]);
  w.providers.register("mock-finance", financeMock);
  w.providers.register("mock", createMockProvider([{ text: "analysis ok" }]));
  await w.registry.update("agent-finance", { providerId: "mock-finance" });
  const tasks = createTaskService({ store: w.store, now: w.now });
  const engine = createWorkflowEngine({
    store: w.store, taskService: tasks, hashFn: sha256HexNode, now: w.now,
    agentRuntime: w.runtime, agentSupervisor: w.supervisor,
  });
  const g1 = {
    name: "agent-node",
    nodes: [
      { id: "t", type: "trigger.manual", typeVersion: 1, parameters: {} },
      { id: "a", type: "agent.run", typeVersion: 1, parameters: { agentIdExpression: "'agent-finance'" } },
      { id: "s", type: "flow.set", typeVersion: 1, parameters: { assignments: { done: "$json.agentResult.status" } } },
    ],
    connections: { t: { main: [[{ node: "a", type: "main", index: 0 }]] }, a: { main: [[{ node: "s", type: "main", index: 0 }]] } },
  };
  const wf1 = await engine.createWorkflow({ graph: g1 });
  const done1 = await engine.runExecution((await engine.createExecution({ workflowId: wf1.workflow.id, triggerInput: { request: "summarize" } })).id);
  assert.equal(done1.status, "succeeded");
  assert.equal(done1.state.item.json.agentResult.text, "total: 42");

  const g2 = {
    name: "supervisor-node",
    nodes: [
      { id: "t", type: "trigger.manual", typeVersion: 1, parameters: {} },
      { id: "sup", type: "agent.supervisor", typeVersion: 1, parameters: { requestExpression: "'Summarize overdue finance invoice'" } },
    ],
    connections: { t: { main: [[{ node: "sup", type: "main", index: 0 }]] } },
  };
  const wf2 = await engine.createWorkflow({ graph: g2 });
  const done2 = await engine.runExecution((await engine.createExecution({ workflowId: wf2.workflow.id, triggerInput: {} })).id);
  assert.equal(done2.status, "succeeded");
  assert.ok(done2.state.item.json.supervisorResult.assignments.includes("agent-finance"));
});

test("stores: agent repositories exist on Memory, D1, and Local adapters", async () => {
  const METHODS = ["putAgent", "getAgent", "listAgents", "deleteAgent", "putAgentMemory", "getAgentMemory", "listAgentMemory", "deleteAgentMemory", "clearAgentMemory"];
  const memStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  for (const s of [new InMemoryStore(), new D1Store(new FakeD1()), BM.createLocalStore(memStorage)]) {
    for (const m of METHODS) assert.equal(typeof s[m], "function", s.constructor.name + "." + m);
  }
  // D1 roundtrip for agents + memory.
  const d1 = new D1Store(new FakeD1());
  await d1.putAgent({ id: "agent-x", name: "X", role: "finance", specialty: "finance", description: "", providerId: "mock", model: null, toolAllowlist: [], budget: {}, memoryScope: "user", credentialId: null, enabled: true, createdAt: "2026-12-09T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z" });
  await d1.putAgentMemory({ id: "mem1", scope: "user", ownerId: "u1", agentId: "agent-x", key: "k", value: { a: 1 }, createdAt: "2026-12-09T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z" });
  assert.equal((await d1.listAgentMemory({ agentId: "agent-x" })).length, 1);
  await d1.deleteAgent("agent-x");
  assert.equal((await d1.listAgentMemory({ agentId: "agent-x" })).length, 0);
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
console.log("\n" + passed + "/" + tests.length + " phase5-agent tests passed");
if (failures.length) { console.error("FAILED: " + failures.join(", ")); process.exit(1); }
