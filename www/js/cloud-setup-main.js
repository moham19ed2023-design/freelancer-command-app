// Self-Service Cloud Setup wizard (Phase 4). Mounts on #/cloud-setup.
// The user's Cloudflare token is stored only via the native secure
// store (Android Keystore) when available; otherwise it is kept in
// memory for this session with an explicit warning. Tokens are never
// logged or sent anywhere except api.cloudflare.com.
import { createCloudflareProvisioner } from "../cloud-core/provisioning.js";

let active = null;

function tr(key) {
  const st = globalThis.FCState ? globalThis.FCState.load() : { settings: { lang: "ar" } };
  return globalThis.FCUI ? globalThis.FCUI.t(st, key) : key;
}
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function secureStore() {
  try { return (globalThis.Capacitor && globalThis.Capacitor.Plugins && globalThis.Capacitor.Plugins.NativeSecureStore) || null; }
  catch { return null; }
}
function randomB64(bytes = 32) {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  let s = "";
  for (const b of buf) s += String.fromCharCode(b);
  return btoa(s);
}
async function sha256Hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function mountWizard() {
  const root = document.getElementById("cloud-setup-root");
  if (!root) return;
  if (active && active.abort) active.abort.abort();
  const controller = new AbortController();
  active = { root, abort: controller };
  const signal = controller.signal;
  const client = globalThis.FCCloudClient.defaultCloudClient();
  let sessionCfToken = null;

  root.replaceChildren();
  const heading = el("h1", null, tr("cloudSetupTitle"));
  const intro = el("p", "muted", tr("cloudSection") + " — " + tr("setupCloud"));
  root.append(heading, intro);

  // Provider choice
  const choice = el("section", "card");
  choice.appendChild(el("h2", null, "Cloudflare"));
  choice.appendChild(el("p", "muted", tr("tokenScopesNote")));
  const cfSteps = el("div");
  cfSteps.hidden = true;
  const startBtn = el("button", "btn primary small", tr("setupCloud")); startBtn.type = "button";
  startBtn.addEventListener("click", () => { cfSteps.hidden = false; }, { signal });
  choice.appendChild(startBtn);
  const supa = el("section", "card");
  supa.appendChild(el("h2", null, "Supabase"));
  supa.appendChild(el("p", "muted", tr("supabaseManualNote")));
  const supaBtn = el("button", "btn small", tr("setupCloud")); supaBtn.type = "button"; supaBtn.disabled = true;
  supa.appendChild(supaBtn);
  root.append(choice, supa, cfSteps);

  // Step 1: account (manual)
  const step1 = el("section", "card");
  const done1 = el("input"); done1.type = "checkbox"; done1.setAttribute("aria-label", tr("cfCreateAccount"));
  const link1 = el("a", "btn small", "dash.cloudflare.com");
  link1.href = "https://dash.cloudflare.com/sign-up"; link1.target = "_blank"; link1.rel = "noopener";
  const row1 = el("div", "btn-row");
  const lab1 = el("span", null, tr("cfCreateAccount"));
  row1.append(lab1, link1, done1);
  step1.appendChild(row1);
  cfSteps.appendChild(step1);

  // Step 2: scoped token (manual approval) + paste fields
  const step2 = el("section", "card");
  step2.appendChild(el("h2", null, tr("cfCreateToken")));
  step2.appendChild(el("p", "muted", "dash.cloudflare.com — " + tr("tokenScopesNote")));
  const link2 = el("a", "btn small", "dash.cloudflare.com");
  link2.href = "https://dash.cloudflare.com/?to=/:account/api-tokens"; link2.target = "_blank"; link2.rel = "noopener";
  const accountInput = el("input"); accountInput.type = "text"; accountInput.setAttribute("aria-label", tr("accountIdLabel"));
  accountInput.placeholder = tr("accountIdLabel");
  const tokenInput = el("input"); tokenInput.type = "password"; tokenInput.autocomplete = "off";
  tokenInput.setAttribute("aria-label", tr("pasteToken")); tokenInput.placeholder = " ••••••••";
  const f1 = el("label", "field"); f1.append(el("span", null, tr("accountIdLabel")), accountInput);
  const f2 = el("label", "field"); f2.append(el("span", null, tr("pasteToken")), tokenInput);
  step2.append(link2, f1, f2);
  cfSteps.appendChild(step2);

  // Step 3: provision (automatic given the token)
  const progress = el("ol"); progress.className = "builder-errors";
  const stepNames = ["verify_token", "create_d1", "create_queue", "apply_schema", "upload_worker", "set_cron", "set_secrets", "health_check"];
  const stepEls = {};
  for (const s of stepNames) { const li = el("li", "muted", s); stepEls[s] = li; progress.appendChild(li); }
  const status = el("p", "muted", ""); status.setAttribute("role", "status");
  const provisionBtn = el("button", "btn primary", tr("provisionBtn")); provisionBtn.type = "button";
  const step3 = el("section", "card");
  step3.append(el("h2", null, tr("provisioning")), provisionBtn, progress, status);
  cfSteps.appendChild(step3);

  async function readCfToken() {
    const store = secureStore();
    if (store) {
      const res = await store.getSecret({ key: "cfToken" });
      if (res && res.value) return res.value;
    }
    return sessionCfToken;
  }

  provisionBtn.addEventListener("click", async () => {
    const token = tokenInput.value.trim();
    const accountId = accountInput.value.trim();
    if (!token || !accountId) { status.textContent = tr("pasteToken"); return; }
    const store = secureStore();
    if (store) {
      try { await store.setSecret({ key: "cfToken", value: token }); }
      catch { status.textContent = tr("secureStoreUnavailable"); return; }
    } else {
      sessionCfToken = token;
      status.textContent = tr("secureStoreUnavailable");
    }
    tokenInput.value = "";
    try { if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(""); } catch { /* ignore */ }
    try {
      const [bundleRes, schemaRes] = await Promise.all([
        fetch("cloud-worker-bundle.js"), fetch("cloud-worker-schema.sql"),
      ]);
      if (!bundleRes.ok || !schemaRes.ok) throw new Error("bundle/schema asset missing");
      const workerCode = await bundleRes.text();
      const schemaSql = await schemaRes.text();
      const installToken = randomB64(32);
      const masterKeyB64 = randomB64(32);
      const provisioner = createCloudflareProvisioner({
        fetchFn: (u, o) => fetch(u, o),
        onStep: ({ step, status: st }) => { if (stepEls[step]) stepEls[step].textContent = step + " — " + st; },
      });
      const result = await provisioner.provision({
        token, accountId, workerCode, schemaSql,
        installTokenHash: await sha256Hex(installToken),
        masterKeyB64,
      });
      await client.setSecret("installToken", installToken);
      client.saveConfig({
        endpoint: result.endpoint, accountId, scriptName: result.scriptName,
        databaseId: result.databaseId, queueName: result.queueName,
        workerVersion: result.workerVersion, linkedAt: new Date().toISOString(),
      });
      status.textContent = tr("provisionDone") + " — " + result.endpoint;
    } catch (e) {
      status.textContent = (tr("provisioning") + " ✗ " + ((e && e.step) || "") + ": " + String((e && e.message) || e));
    }
  }, { signal });

  // Step 4: sync + teardown
  const step4 = el("section", "card");
  const syncStatus = el("p", "muted", ""); syncStatus.setAttribute("role", "status");
  const syncBtn = el("button", "btn small", tr("syncCloud")); syncBtn.type = "button";
  syncBtn.addEventListener("click", async () => {
    try {
      const rawDb = JSON.parse(localStorage.getItem("fcw1") || "{}");
      const localDb = { workflows: rawDb.workflows || [], versions: rawDb.versions || [], executions: rawDb.executions || [] };
      const merged = await client.syncNow(localDb).then(async (m) => { return { db: Object.assign({}, rawDb, m.db), stats: m.stats }; });
      localStorage.setItem("fcw1", JSON.stringify(merged.db));
      syncStatus.textContent = tr("syncDone");
    } catch (e) {
      syncStatus.textContent = tr("cloudNotLinked") + " — " + String((e && e.message) || e);
    }
  }, { signal });
  const teardownBtn = el("button", "btn small danger", tr("teardownCloud")); teardownBtn.type = "button";
  teardownBtn.addEventListener("click", async () => {
    const cfg = client.getConfig();
    if (!cfg) { syncStatus.textContent = tr("cloudNotLinked"); return; }
    if (!confirm(tr("teardownCloud") + "?")) return;
    try {
      const token = await readCfToken();
      const provisioner = createCloudflareProvisioner({ fetchFn: (u, o) => fetch(u, o) });
      const res = await provisioner.teardown({
        token, accountId: cfg.accountId, scriptName: cfg.scriptName,
        databaseId: cfg.databaseId, queueName: cfg.queueName,
      });
      client.clearConfig();
      await client.deleteSecret("cfToken");
      await client.deleteSecret("installToken");
      sessionCfToken = null;
      syncStatus.textContent = tr("teardownDone") + (res.errors.length ? " (" + res.errors.join("; ") + ")" : "");
    } catch (e) {
      syncStatus.textContent = String((e && e.message) || e);
    }
  }, { signal });
  step4.append(el("h2", null, tr("cloudLinked")), syncBtn, teardownBtn, syncStatus);
  cfSteps.appendChild(step4);
}

function routeIsSetup() {
  try { return globalThis.FCApp && globalThis.FCApp.parseRoute(location.hash).name === "cloud-setup"; }
  catch { return false; }
}
function ensure() {
  if (routeIsSetup()) {
    const root = document.getElementById("cloud-setup-root");
    if (root && (!active || active.root !== root)) {
      mountWizard().catch((e) => { const r = document.getElementById("cloud-setup-root"); if (r) r.textContent = String((e && e.message) || e); });
    }
  } else if (active) {
    active.abort.abort();
    active = null;
  }
}
window.addEventListener("hashchange", ensure);
document.addEventListener("DOMContentLoaded", ensure);
ensure();
