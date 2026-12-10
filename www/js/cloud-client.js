/* Cloud client (Phase 4): talks only to the user's own worker endpoint.
   Tokens live in the native secure store (Android Keystore) when
   available; the publishable config (endpoint/ids) lives in fcCloud1.
   Classic UMD script (browser global + Node require for tests). */
(function (root, factory) {
  var api = factory();
  root.FCCloudClient = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  var CONFIG_KEY = "fcCloud1";

  function clone(v) { return v == null ? v : JSON.parse(JSON.stringify(v)); }

  function mergeCloudIntoLocal(localDb, cloud) {
    const db = clone(localDb || {});
    db.workflows = db.workflows || [];
    db.versions = db.versions || [];
    db.executions = db.executions || [];
    let conflicts = 0, addedWorkflows = 0, addedVersions = 0, addedExecutions = 0;
    const versionsById = new Map(db.versions.map((v) => [v.id, v]));
    const incomingVersions = [];
    if (cloud && cloud.versionsByWorkflow) {
      for (const list of Object.values(cloud.versionsByWorkflow)) incomingVersions.push(...list);
    }
    if (cloud && Array.isArray(cloud.versions)) incomingVersions.push(...cloud.versions);
    for (const v of incomingVersions) {
      const cur = versionsById.get(v.id);
      if (!cur) { db.versions.push(clone(v)); versionsById.set(v.id, v); addedVersions++; }
      else if (cur.hash !== v.hash) conflicts++;
    }
    for (const wF of (cloud && cloud.workflows) || []) {
      const i = db.workflows.findIndex((x) => x.id === wF.id);
      if (i < 0) { db.workflows.push(clone(wF)); addedWorkflows++; }
      else if (String(wF.updatedAt || "") > String(db.workflows[i].updatedAt || "")) {
        db.workflows[i] = clone(wF);
      }
    }
    const execById = new Map(db.executions.map((e) => [e.id, e]));
    for (const e of (cloud && cloud.executions) || []) {
      const cur = execById.get(e.id);
      if (!cur) { db.executions.push(clone(e)); execById.set(e.id, e); addedExecutions++; }
      else if ((e.version || 0) > (cur.version || 0)) {
        db.executions[db.executions.indexOf(cur)] = clone(e);
        execById.set(e.id, e);
      }
    }
    return { db, stats: { addedWorkflows, addedVersions, addedExecutions, conflicts } };
  }

  function createCloudClient({ storage, secureStore = null, fetchFn = null }) {
    if (!storage) throw new Error("cloud client requires storage");
    const doFetch = fetchFn || ((u, o) => fetch(u, o));
    function getConfig() {
      try { const raw = storage.getItem(CONFIG_KEY); return raw ? JSON.parse(raw) : null; }
      catch { return null; }
    }
    function saveConfig(cfg) { storage.setItem(CONFIG_KEY, JSON.stringify(cfg)); }
    function clearConfig() { storage.removeItem(CONFIG_KEY); }
    async function setSecret(name, value) {
      if (!secureStore) throw new Error("secure store unavailable");
      await secureStore.setSecret({ key: name, value: String(value) });
    }
    async function getSecret(name) {
      if (!secureStore) return null;
      const res = await secureStore.getSecret({ key: name });
      return res && res.value ? res.value : null;
    }
    async function deleteSecret(name) {
      if (secureStore) { try { await secureStore.deleteSecret({ key: name }); } catch { /* best effort */ } }
    }
    async function request(path, { method = "GET", body = null, auth = true } = {}) {
      const cfg = getConfig();
      if (!cfg || !cfg.endpoint) throw new Error("cloud not linked");
      const headers = { "content-type": "application/json" };
      if (auth) {
        const token = await getSecret("installToken");
        if (!token) throw new Error("cloud not linked (missing installation token)");
        headers.authorization = "Bearer " + token;
      }
      const res = await doFetch(cfg.endpoint.replace(/\/$/, "") + path, {
        method, headers, body: body != null ? JSON.stringify(body) : undefined,
      });
      let data = null;
      try { data = await res.json(); } catch { data = null; }
      if (!res.ok) throw new Error((data && (data.message || data.error)) || ("HTTP " + res.status));
      return data;
    }
    const client = {
      getConfig, saveConfig, clearConfig, setSecret, getSecret, deleteSecret, request,
      async health() {
        const cfg = getConfig();
        if (!cfg || !cfg.endpoint) throw new Error("cloud not linked");
        const res = await doFetch(cfg.endpoint.replace(/\/$/, "") + "/health", { method: "GET" });
        return res.json();
      },
      listWorkflows: () => request("/workflows"),
      getWorkflow: (id) => request("/workflows/" + encodeURIComponent(id)),
      publishVersion: (id, graph, label) => request("/workflows/" + encodeURIComponent(id) + "/versions", { method: "POST", body: { graph, label: label || null } }),
      createExecution: (id, triggerInput = {}) => request("/workflows/" + encodeURIComponent(id) + "/executions", { method: "POST", body: { triggerInput } }),
      getExecution: (id) => request("/executions/" + encodeURIComponent(id)),
      syncDefinitions(localDb) {
        const payload = {
          workflows: (localDb.workflows || []).map((w) => ({
            workflow: w,
            versions: (localDb.versions || []).filter((v) => v.workflowId === w.id),
          })),
        };
        return request("/sync/import", { method: "POST", body: payload });
      },
      pullDefinitions: () => request("/sync/export"),
      async syncNow(localDb) {
        await client.syncDefinitions(localDb);
        const cloud = await client.pullDefinitions();
        return mergeCloudIntoLocal(localDb, cloud);
      },
      async publishAndRun({ localDb, workflowId, graph, label = "Builder test run", triggerInput = {}, pollMs = 800, timeoutMs = 30000, sleepFn = null } = {}) {
        const sleep = sleepFn || ((ms) => new Promise((r) => setTimeout(r, ms)));
        try {
          await client.getWorkflow(workflowId);
        } catch (e) {
          if (localDb) await client.syncDefinitions(localDb);
          else throw e;
        }
        await client.publishVersion(workflowId, graph, label);
        const exec = await client.createExecution(workflowId, triggerInput);
        const deadline = Date.now() + timeoutMs;
        let current = exec;
        while (Date.now() < deadline) {
          if (["succeeded", "failed", "cancelled", "waiting_approval"].includes(current.status)) return current;
          await sleep(pollMs);
          current = await client.getExecution(exec.id);
        }
        return current;
      },
    };
    return client;
  }

  function secureStoreFromCapacitor() {
    try {
      return (globalThis.Capacitor && globalThis.Capacitor.Plugins && globalThis.Capacitor.Plugins.NativeSecureStore) || null;
    } catch { return null; }
  }
  function defaultCloudClient() {
    return createCloudClient({
      storage: globalThis.localStorage,
      secureStore: secureStoreFromCapacitor(),
      fetchFn: (u, o) => fetch(u, o),
    });
  }

  return { CONFIG_KEY, createCloudClient, mergeCloudIntoLocal, defaultCloudClient, secureStoreFromCapacitor };
});
