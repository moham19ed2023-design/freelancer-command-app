// Phase-3 builder-model acceptance tests: pure graph operations,
// catalog/copy parity with the cloud core, local-store persistence,
// draft/view separation. Offline; no DOM needed for the model layer.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import vm from "node:vm";
import {
  InMemoryStore, createTaskService, createWorkflowEngine, createNodeRegistry, registerBuiltinNodes,
} from "../core/index.js";
import { sha256HexNode } from "../core/crypto-node.js";

const require = createRequire(import.meta.url);
const BM = require("../../www/js/builder-model.js");
// Load generated catalog into globalThis for BM defaults.
vm.runInThisContext(readFileSync(new URL("../../www/js/node-catalog-data.js", import.meta.url), "utf8"));

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }
const N = (id, type, parameters = {}) => ({ id, type, typeVersion: 1, position: [100, 100], parameters });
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

test("sha256: known vectors (empty, abc, 56-byte multi-block)", () => {
  assert.equal(BM.sha256HexSync(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(BM.sha256HexSync("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(
    BM.sha256HexSync("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"),
    "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
});

test("catalog parity: generated catalog matches cloud registry descriptors", () => {
  const registry = createNodeRegistry();
  registerBuiltinNodes(registry, {});
  const fromRegistry = Object.fromEntries(registry.list().map((n) => [n.type, n]));
  const catalog = Object.fromEntries(globalThis.FCNodeCatalog.nodes.map((n) => [n.type, n]));
  assert.deepEqual(Object.keys(catalog).sort(), Object.keys(fromRegistry).sort());
  for (const [type, desc] of Object.entries(fromRegistry)) {
    assert.deepEqual(catalog[type].ports, desc.ports, type + " ports");
    assert.equal(catalog[type].riskClass, desc.riskClass, type + " riskClass");
    assert.equal(catalog[type].typeVersion, desc.typeVersion, type + " typeVersion");
    const req = (d) => Object.entries(d.parameters || {}).filter(([, v]) => v.required).map(([k]) => k).sort();
    assert.deepEqual(req(catalog[type]), req(desc), type + " required params");
  }
});

test("copied core parity: www/cloud-core is byte-identical to cloud-agent/core", () => {
  const files = readdirSync(new URL("../core/", import.meta.url)).filter((f) => f.endsWith(".js"));
  assert.ok(files.length >= 15);
  for (const f of files) {
    const a = readFileSync(new URL("../core/" + f, import.meta.url), "utf8");
    const b = readFileSync(new URL("../../www/cloud-core/" + f, import.meta.url), "utf8");
    assert.equal(b, a, f + " drifted from cloud-agent/core — rerun tools/copy-cloud-core.mjs");
  }
});

test("model: add/duplicate/remove nodes and connections with port validation", () => {
  let g = BM.createEmptyGraph("demo");
  const triggerId = g.nodes[0].id;
  const added = BM.addNodeToGraph(g, "flow.set", { position: [300, 180] });
  g = added.graph;
  assert.equal(added.node.parameters.assignments !== undefined, true);
  const c1 = BM.connectNodes(g, triggerId, "main", added.node.id);
  assert.equal(c1.ok, true);
  g = c1.graph;
  const dup = BM.connectNodes(g, triggerId, "main", added.node.id);
  assert.equal(dup.ok, false);
  assert.equal(dup.error, "duplicate_connection");
  const badPort = BM.connectNodes(g, added.node.id, "bogus", triggerId);
  assert.equal(badPort.ok, false);
  assert.equal(badPort.error, "invalid_port");
  const dupNode = BM.duplicateNodeInGraph(g, added.node.id, { id: "copy1" });
  assert.ok(dupNode);
  dupNode.graph.nodes.find((n) => n.id === "copy1").parameters.assignments = { x: "9" };
  assert.equal(g.nodes.find((n) => n.id === added.node.id).parameters.assignments.x, undefined);
  const removed = BM.removeNodeFromGraph(dupNode.graph, added.node.id);
  assert.ok(!removed.nodes.some((n) => n.id === added.node.id));
  assert.ok(!JSON.stringify(removed.connections).includes(added.node.id));
});

test("model: switch case ports connect via wildcard descriptor", () => {
  let g = BM.createEmptyGraph("sw");
  const t = g.nodes[0].id;
  const swAdd = BM.addNodeToGraph(g, "flow.switch");
  const sw = swAdd.node;
  g = BM.addNodeToGraph(swAdd.graph, "flow.set").graph;
  const set = g.nodes[g.nodes.length - 1];
  const c = BM.connectNodes(g, sw.id, "case:invoice", set.id);
  assert.equal(c.ok, true);
  const bad = BM.connectNodes(c.graph, sw.id, "case:", set.id);
  assert.equal(bad.ok, true); // "case:" with empty value matches wildcard prefix; builder UI must supply a value
  assert.ok(t);
});

test("model: validateGraphForBuilder reports located errors", () => {
  const catalog = globalThis.FCNodeCatalog.nodes;
  const cycle = BM.validateGraphForBuilder(G("x", [
    N("t", "trigger.manual"), N("a", "flow.set"), N("b", "flow.set"),
  ], conn({ t: { main: ["a"] }, a: { main: ["b"] }, b: { main: ["a"] } })), catalog);
  assert.ok(cycle.errors.some((e) => e.code === "cycle_without_loop"));
  const unknown = BM.validateGraphForBuilder(G("x", [
    N("t", "trigger.manual"), N("a", "nope.unknown"),
  ], conn({ t: { main: ["a"] } })), catalog);
  assert.ok(unknown.errors.some((e) => e.code === "unknown_node_type"));
  const secret = BM.validateGraphForBuilder(G("x", [
    N("t", "trigger.manual"), N("a", "flow.set", { assignments: { apiKey: "'sk-live-1'" } }),
  ], conn({ t: { main: ["a"] } })), catalog);
  assert.ok(secret.errors.some((e) => e.code === "credential_value_in_params"));
  const good = BM.validateGraphForBuilder(G("x", [
    N("t", "trigger.manual"), N("a", "flow.set", { assignments: { v: "1" } }),
  ], conn({ t: { main: ["a"] } })), catalog);
  assert.equal(good.ok, true);
});

test("drafts: serialize/parse roundtrip keeps view state out of the graph", () => {
  const g = BM.createEmptyGraph("d");
  const json = BM.serializeDraft({ graph: g, positions: { n1: [10, 20] }, casePorts: { sw: ["invoice"] }, viewport: { x: 5, y: 6, k: 1.5 } });
  const parsed = BM.parseDraft(json);
  assert.deepEqual(parsed.positions, { n1: [10, 20] });
  assert.deepEqual(parsed.casePorts, { sw: ["invoice"] });
  assert.deepEqual(parsed.viewport, { x: 5, y: 6, k: 1.5 });
  assert.ok(!("viewport" in parsed.graph) && !("positions" in parsed.graph));
  assert.equal(BM.parseDraft("{broken"), null);
});

test("view metadata does not affect execution (positions ignored by engine)", async () => {
  const mk = (pos) => {
    let t = Date.parse("2026-12-09T00:00:00.000Z");
    const now = () => new Date(t).toISOString();
    const store = new InMemoryStore();
    const tasks = createTaskService({ store, now });
    const engine = createWorkflowEngine({ store, taskService: tasks, hashFn: sha256HexNode, now });
    return engine;
  };
  const mkGraph = (pos) => ({
    name: "pos", nodes: [
      { id: "t", type: "trigger.manual", typeVersion: 1, position: pos, parameters: {} },
      { id: "s", type: "flow.set", typeVersion: 1, position: pos, parameters: { assignments: { v: "$json.base + 1" } } },
    ], connections: conn({ t: { main: ["s"] } }),
  });
  const runWith = async (pos) => {
    const engine = mk();
    const { workflow } = await engine.createWorkflow({ graph: mkGraph(pos) });
    const exec = await engine.createExecution({ workflowId: workflow.id, triggerInput: { base: 41 } });
    const done = await engine.runExecution(exec.id);
    return { status: done.status, vars: done.state.vars, json: done.state.item.json };
  };
  const a = await runWith([0, 0]);
  const b = await runWith([9999, -500]);
  assert.deepEqual(b, a);
  assert.equal(a.vars.v, 42);
});

function fakeStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), _map: m };
}

test("local store + library: persistence across instances, versions, restore, tamper", async () => {
  const storage = fakeStorage();
  const lib1 = BM.createWorkflowLibrary(storage);
  const g1 = BM.createEmptyGraph("persisted");
  const { workflow, version: v1 } = await lib1.createWorkflow("persisted", g1);
  const g2 = JSON.parse(JSON.stringify(g1));
  g2.nodes.push({ id: "extra", type: "flow.set", typeVersion: 1, position: [300, 200], parameters: { assignments: { v: "1" } } });
  g2.connections = conn({ [g1.nodes[0].id]: { main: ["extra"] } });
  const { version: v2 } = await lib1.saveNewVersion(workflow.id, g2, { label: "v2" });
  // Fresh instances over the same storage see persisted state.
  const lib2 = BM.createWorkflowLibrary(storage);
  const versions = await lib2.listVersions(workflow.id);
  assert.equal(versions.length, 2);
  assert.equal(versions[0].id, v2.id);
  const restored = await lib2.restoreVersion(workflow.id, v1.id);
  assert.deepEqual(restored.version.graph.nodes.map((n) => n.id), v1.graph.nodes.map((n) => n.id));
  // Tamper with stored blob: restore must refuse.
  const blob = JSON.parse(storage.getItem("fcw1"));
  blob.versions.find((x) => x.id === v1.id).graph.name = "TAMPERED";
  storage.setItem("fcw1", JSON.stringify(blob));
  await assert.rejects(() => lib2.restoreVersion(workflow.id, v1.id), /integrity/);
});

test("local store: task service persists across instances (Phase-0 semantics)", async () => {
  const storage = fakeStorage();
  let t = Date.parse("2026-12-09T00:00:00.000Z");
  const now = () => new Date(t).toISOString();
  const tasks1 = createTaskService({ store: BM.createLocalStore(storage), now });
  const { task } = await tasks1.enqueue({ userId: "u", type: "ping", idempotencyKey: "k1" });
  const claim = await tasks1.claimNext({ workerId: "w" });
  const tasks2 = createTaskService({ store: BM.createLocalStore(storage), now });
  const done = await tasks2.complete(task.id, claim.claimedVersion, { pong: true });
  assert.equal(done.status, "succeeded");
  const reloaded = await BM.createLocalStore(storage).getTask(task.id);
  assert.equal(reloaded.status, "succeeded");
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
console.log("\n" + passed + "/" + tests.length + " builder-model tests passed");
if (failures.length) { console.error("FAILED: " + failures.join(", ")); process.exit(1); }
