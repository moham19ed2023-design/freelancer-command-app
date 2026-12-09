// Cloudflare provisioning client (user-owned account only).
// All network access goes through the injected fetchFn; tokens are
// passed per-call and never logged. Every step is idempotent so a
// failed setup can be resumed by simply running provision() again.

export class ProvisioningError extends Error {
  constructor(step, message, completed = []) {
    super(message);
    this.name = "ProvisioningError";
    this.step = step;
    this.completed = completed;
  }
}

export function splitSqlStatements(sql) {
  return String(sql)
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter((s) => s && !s.split("\n").every((l) => l.trim().startsWith("--")));
}

export function createCloudflareProvisioner({ fetchFn, apiBase = "https://api.cloudflare.com/client/v4", onStep = null } = {}) {
  if (typeof fetchFn !== "function") throw new Error("provisioner requires a fetchFn");
  async function api(step, completed, method, path, { token, body = null, formData = null } = {}) {
    const init = {
      method,
      headers: { authorization: "Bearer " + token },
    };
    if (formData) init.body = formData;
    else if (body != null) {
      init.headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetchFn(apiBase + path, init);
    } catch (e) {
      throw new ProvisioningError(step, "network error at " + path + ": " + String(e && e.message || e), completed.slice());
    }
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok || (data && data.success === false)) {
      const msg = (data && data.errors && data.errors[0] && data.errors[0].message) || ("HTTP " + res.status);
      const err = new ProvisioningError(step, msg, completed.slice());
      err.rawMessage = msg;
      throw err;
    }
    return data ? data.result : null;
  }
  function emit(step, status, detail = "") {
    if (onStep) { try { onStep({ step, status, detail }); } catch { /* progress UI must never break provisioning */ } }
  }
  async function step(completed, name, fn) {
    emit(name, "start");
    try {
      const out = await fn();
      completed.push(name);
      emit(name, "ok");
      return out;
    } catch (e) {
      emit(name, "error", String(e && e.message || e));
      throw e;
    }
  }
  const isExists = (e) => /already exists|duplicate|already in use/i.test(String(e && (e.rawMessage || e.message) || ""));

  async function listD1(token, accountId) {
    const list = await api("d1_list", [], "GET", "/accounts/" + accountId + "/d1/database", { token });
    return Array.isArray(list) ? list : [];
  }
  async function listQueues(token, accountId) {
    const list = await api("queues_list", [], "GET", "/accounts/" + accountId + "/queues", { token });
    return Array.isArray(list) ? list : [];
  }
  const queueIdOf = (q) => q.queue_id || q.id || null;
  const queueNameOf = (q) => q.queue_name || q.name || null;

  async function provision({ token, accountId, scriptName = "freelancer-ledger-agent", databaseName = "freelancer-ledger", queueName = "agent_tasks_queue", workerCode, schemaSql = "", installTokenHash = "", masterKeyB64 = "", workerVersion = "phase4-cloudflare-v1", cron = "* * * * *" }) {
    if (!token || !accountId) throw new ProvisioningError("validate", "token and accountId are required", []);
    if (!workerCode) throw new ProvisioningError("validate", "workerCode bundle is required", []);
    const completed = [];

    await step(completed, "verify_token", async () => {
      await api("verify_token", completed, "GET", "/accounts/" + accountId + "/tokens/verify", { token });
    });

    const db = await step(completed, "create_d1", async () => {
      try {
        return await api("create_d1", completed, "POST", "/accounts/" + accountId + "/d1/database", { token, body: { name: databaseName } });
      } catch (e) {
        if (!isExists(e)) throw e;
        const found = (await listD1(token, accountId)).find((d) => d.name === databaseName);
        if (!found) throw e;
        return found;
      }
    });
    const databaseId = db.uuid || db.id;

    const queue = await step(completed, "create_queue", async () => {
      try {
        return await api("create_queue", completed, "POST", "/accounts/" + accountId + "/queues", { token, body: { queue_name: queueName } });
      } catch (e) {
        if (!isExists(e)) throw e;
        const found = (await listQueues(token, accountId)).find((q) => queueNameOf(q) === queueName);
        if (!found) throw e;
        return found;
      }
    });
    const queueId = queueIdOf(queue);

    await step(completed, "apply_schema", async () => {
      for (const sql of splitSqlStatements(schemaSql)) {
        await api("apply_schema", completed, "POST", "/accounts/" + accountId + "/d1/database/" + databaseId + "/query", { token, body: { sql } });
      }
    });

    await step(completed, "upload_worker", async () => {
      const metadata = {
        main_module: "index.js",
        compatibility_date: "2024-11-01",
        bindings: [
          { type: "d1", name: "DB", id: databaseId },
          { type: "queues", name: "TASK_QUEUE", queue_name: queueName },
          { type: "plain_text", name: "WORKER_VERSION", text: workerVersion },
        ],
      };
      const form = new FormData();
      form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
      form.append("index.js", new Blob([workerCode], { type: "application/javascript+module" }), "index.js");
      await api("upload_worker", completed, "PUT", "/accounts/" + accountId + "/workers/scripts/" + scriptName, { token, formData: form });
    });

    if (cron) {
      await step(completed, "set_cron", async () => {
        await api("set_cron", completed, "PUT", "/accounts/" + accountId + "/workers/scripts/" + scriptName + "/schedules", { token, body: { triggers: [{ cron }] } });
      });
    }

    await step(completed, "set_secrets", async () => {
      const secrets = [];
      if (installTokenHash) secrets.push({ name: "INSTALL_TOKEN_HASH", text: installTokenHash });
      if (masterKeyB64) secrets.push({ name: "MASTER_KEY_B64", text: masterKeyB64 });
      for (const s of secrets) {
        await api("set_secrets", completed, "PUT", "/accounts/" + accountId + "/workers/scripts/" + scriptName + "/secrets", { token, body: s });
      }
    });

    const subdomain = await step(completed, "health_check", async () => {
      const sub = await api("health_check", completed, "GET", "/accounts/" + accountId + "/workers/subdomain", { token });
      const endpoint = "https://" + scriptName + "." + sub.subdomain + ".workers.dev";
      let lastErr = null;
      for (let i = 0; i < 5; i++) {
        try {
          const res = await fetchFn(endpoint + "/health", { method: "GET" });
          const data = res && typeof res.json === "function" ? await res.json() : null;
          if (res.ok && data && data.ok) return sub.subdomain;
          lastErr = new Error("health returned not-ok");
        } catch (e) { lastErr = e; }
      }
      throw new ProvisioningError("health_check", "worker health check failed: " + String(lastErr && lastErr.message || lastErr), completed.slice());
    });

    return {
      accountId, scriptName, databaseId, queueId, queueName,
      endpoint: "https://" + scriptName + "." + subdomain + ".workers.dev",
      workerVersion, completedSteps: completed,
    };
  }

  async function teardown({ token, accountId, scriptName = "freelancer-ledger-agent", databaseName = "freelancer-ledger", queueName = "agent_tasks_queue", databaseId = null }) {
    const deleted = [];
    const errors = [];
    async function attempt(label, fn) {
      try { await fn(); deleted.push(label); }
      catch (e) { errors.push(label + ": " + String(e && e.message || e)); }
    }
    await attempt("worker", async () => {
      await api("teardown", [], "DELETE", "/accounts/" + accountId + "/workers/scripts/" + scriptName, { token });
    });
    await attempt("queue", async () => {
      const queues = await listQueues(token, accountId);
      const q = queues.find((x) => queueNameOf(x) === queueName);
      const qid = q ? queueIdOf(q) : null;
      if (!qid) return;
      await api("teardown", [], "DELETE", "/accounts/" + accountId + "/queues/" + qid, { token });
    });
    await attempt("d1", async () => {
      let dbId = databaseId;
      if (!dbId) {
        const found = (await listD1(token, accountId)).find((d) => d.name === databaseName);
        dbId = found && (found.uuid || found.id);
      }
      if (!dbId) return;
      await api("teardown", [], "DELETE", "/accounts/" + accountId + "/d1/database/" + dbId, { token });
    });
    return { deleted, errors };
  }

  return { provision, teardown, listD1, listQueues };
}
