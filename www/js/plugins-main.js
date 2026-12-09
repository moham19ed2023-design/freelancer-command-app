// Plugins & Marketplace screen (Phase 7). Mounts on #/plugins into
// the classic shell's #plugins-root. Installs persist in the local
// store (fcw1) exactly like bridges/agents; node registration happens
// through the one shared Node Registry in the builder engine.
// Marketplace sources: bundled samples + user-added external repos
// (fetched as DATA manifests; signature status always shown, and a
// plugin is never trusted merely for appearing in a catalog).
import {
  createPluginRegistry, createNodeRegistry, createPolicy, createVault,
  samplePluginPackages, PLUGIN_PERMISSIONS,
} from "../cloud-core/index.js";
import { browserDnsResolver, isLocalOrigin } from "./mcp-browser-transport.js";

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
async function sha256Hex(text) {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function secureStore() {
  try { return (globalThis.Capacitor && globalThis.Capacitor.Plugins && globalThis.Capacitor.Plugins.NativeSecureStore) || null; }
  catch { return null; }
}
function createWebCryptoAdapter(masterKeyB64) {
  let keyPromise = null;
  async function key() {
    if (!keyPromise) {
      const bin = atob(masterKeyB64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      keyPromise = crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
    }
    return keyPromise;
  }
  return {
    async encrypt(plaintext) {
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, await key(), new TextEncoder().encode(String(plaintext)));
      return { nonceB64: btoa(String.fromCharCode(...nonce)), ciphertextB64: btoa(String.fromCharCode(...new Uint8Array(ct))) };
    },
    async decrypt({ nonceB64, ciphertextB64 }) {
      const dec = (b64) => { const bin = atob(b64); const o = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) o[i] = bin.charCodeAt(i); return o; };
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: dec(nonceB64) }, await key(), dec(ciphertextB64));
      return new TextDecoder().decode(pt);
    },
  };
}
async function createVaultIfAvailable(store) {
  try {
    const secure = secureStore();
    if (!secure) return null;
    let keyRes = await secure.getSecret({ key: "vaultMasterKey" });
    let key = keyRes && keyRes.value;
    if (!key) {
      const buf = new Uint8Array(32);
      crypto.getRandomValues(buf);
      key = btoa(String.fromCharCode(...buf));
      await secure.setSecret({ key: "vaultMasterKey", value: key });
    }
    return createVault({ store, cryptoAdapter: createWebCryptoAdapter(key) });
  } catch { return null; }
}

async function mountPlugins() {
  const root = document.getElementById("plugins-root");
  if (!root || !globalThis.FCBuilderModel) return;
  if (active && active.abort) active.abort.abort();
  const controller = new AbortController();
  active = { root, abort: controller };
  const signal = controller.signal;
  const store = globalThis.FCBuilderModel.createLocalStore(localStorage);
  const policy = createPolicy({ hashFn: sha256Hex });
  const localOrigin = isLocalOrigin();
  const plugins = createPluginRegistry({
    store, nodeRegistry: createNodeRegistry(), policy,
    vault: await createVaultIfAvailable(store),
    sha256HexFn: sha256Hex,
    fetchFn: (u, o) => fetch(u, o),
    resolver: browserDnsResolver,
    allowPrivateHostsForTest: localOrigin,
  });
  const statusEl = el("p", "muted", ""); statusEl.setAttribute("role", "status");
  let catalogCache = null;
  let searchText = "";
  let categoryFilter = "";

  async function loadCatalog() {
    const entries = [];
    for (const pkg of await samplePluginPackages(sha256Hex)) {
      const m = pkg.manifest;
      entries.push({
        id: m.id, name: m.name, publisher: m.publisher, version: m.version,
        kind: m.kind || "declarative", description: m.description || "", category: m.category || "general",
        permissions: m.permissions || [], dependencies: m.dependencies || [], compatibility: m.compatibility || {},
        signatureStatus: "integrity_only", manifest: m, signature: pkg.signature, source: tr("bundledSource"),
      });
    }
    for (const repo of await plugins.listRepos()) {
      try {
        for (const e of await plugins.fetchRepoCatalog(repo.id)) entries.push({ ...e, source: repo.name });
      } catch (e) {
        entries.push({ id: null, source: repo.name, error: String((e && e.message) || e) });
      }
    }
    catalogCache = entries;
    return entries;
  }

  function metaLine(entry) {
    const deps = (entry.dependencies || []).map((d) => d.id + "@" + (d.range || "*")).join(", ") || "—";
    const compat = entry.compatibility ? JSON.stringify(entry.compatibility) : "—";
    return (entry.publisher || "") + " · v" + (entry.version || "") + "\n" +
      tr("signatureStatus") + ": " + (entry.signatureStatus || "?") + " · " + tr("source") + ": " + (entry.source || "") + "\n" +
      tr("pluginPermissions") + ": " + ((entry.permissions || []).join(", ") || "—") + "\n" +
      tr("requiresPlugins") + ": " + deps + "\n" + tr("compatibility") + ": " + compat;
  }

  async function render() {
    if (controller.signal.aborted) return;
    root.replaceChildren();
    const installs = await plugins.listInstalled();
    const installedById = Object.fromEntries(installs.map((p) => [p.id, p]));
    const catalog = catalogCache || (await loadCatalog());

    /* ---- Marketplace ---- */
    const marketCard = el("section", "card form");
    marketCard.appendChild(el("h2", null, tr("marketplace")));
    const searchInput = el("input");
    searchInput.type = "search"; searchInput.value = searchText;
    searchInput.setAttribute("aria-label", tr("searchPlugins"));
    searchInput.placeholder = tr("searchPlugins");
    searchInput.addEventListener("input", () => { searchText = searchInput.value.toLowerCase(); render(); }, { signal });
    const catSel = el("select");
    catSel.setAttribute("aria-label", tr("category"));
    const cats = ["", ...new Set(catalog.filter((e) => e.id).map((e) => e.category || "general"))];
    for (const c of cats) {
      const o = el("option", null, c || tr("allCategories")); o.value = c; catSel.appendChild(o);
    }
    catSel.value = categoryFilter;
    catSel.addEventListener("change", () => { categoryFilter = catSel.value; render(); }, { signal });
    const fSearch = el("label", "field"); fSearch.append(el("span", null, tr("searchPlugins")), searchInput);
    const fCat = el("label", "field"); fCat.append(el("span", null, tr("category")), catSel);
    marketCard.append(fSearch, fCat);
    root.appendChild(marketCard);

    const visible = catalog.filter((e) => e.id &&
      (!searchText || (e.id + " " + e.name + " " + (e.description || "")).toLowerCase().includes(searchText)) &&
      (!categoryFilter || e.category === categoryFilter));
    for (const entry of catalog.filter((e) => e.error)) {
      root.appendChild(el("p", "card muted", tr("source") + " " + entry.source + ": " + entry.error));
    }
    if (!visible.length) root.appendChild(el("p", "card muted", tr("noCatalogPlugins")));
    for (const entry of visible) {
      const installed = installedById[entry.id];
      const card = el("section", "card");
      const head = el("div", "row-between");
      head.append(el("strong", null, entry.name), el("span", "pill pill-draft", "v" + entry.version));
      card.append(head, el("p", "muted tool-chip-label", entry.description || ""), el("p", "muted plugin-meta", metaLine(entry)));
      const details = el("details");
      details.appendChild(el("summary", null, tr("pluginDetails")));
      const nodes = ((entry.manifest.contributions || {}).nodes || []).map((n) => n.type).join(", ") || "—";
      const tools = ((entry.manifest.contributions || {}).agentTools || []).map((n) => n.name).join(", ") || "—";
      details.appendChild(el("p", "muted plugin-meta", tr("toolsList") + ": " + nodes + "\n" + (tr("pluginAgentTools")) + ": " + tools));
      card.appendChild(details);
      const row = el("div", "btn-row");
      if (!installed) {
        const btn = el("button", "btn small primary", tr("installPlugin")); btn.type = "button";
        btn.addEventListener("click", async () => {
          try {
            await plugins.install({ manifest: entry.manifest, signature: entry.signature });
            statusEl.textContent = tr("pluginInstalled") + " " + entry.id;
          } catch (e) { statusEl.textContent = String((e && e.message) || e); }
          catalogCache = null; render();
        }, { signal });
        row.appendChild(btn);
      } else if (entry.version !== installed.version) {
        const btn = el("button", "btn small primary", tr("updatePlugin")); btn.type = "button";
        btn.addEventListener("click", async () => {
          try {
            await plugins.update(entry.id, { manifest: entry.manifest, signature: entry.signature });
            statusEl.textContent = tr("pluginUpdated") + " " + entry.id;
          } catch (e) { statusEl.textContent = String((e && e.message) || e); }
          catalogCache = null; render();
        }, { signal });
        row.appendChild(btn);
      } else {
        row.appendChild(el("span", "pill pill-draft", tr("pluginInstalled")));
      }
      card.appendChild(row);
      root.appendChild(card);
    }

    /* ---- Installed plugins ---- */
    root.appendChild(el("h2", null, tr("installedPlugins")));
    if (!installs.length) root.appendChild(el("p", "card muted", tr("noPlugins")));
    const audit = await store.listAudit({ limit: 500 });
    for (const rec of installs) {
      const card = el("section", "card");
      const head = el("div", "row-between");
      head.append(el("strong", null, (rec.manifest && rec.manifest.name) || rec.id),
        el("span", "pill pill-draft", rec.enabled ? tr("pluginEnabled") : tr("pluginDisabled")));
      card.append(head);
      card.appendChild(el("p", "muted plugin-meta",
        rec.id + " · v" + rec.version + "\n" + tr("signatureStatus") + ": " + (rec.signatureStatus || "?") +
        (rec.signer ? " (" + rec.signer + ")" : "") + "\n" +
        tr("workflowNodes") + ": " + (((rec.manifest.contributions || {}).nodes || []).map((n) => n.type).join(", ") || "—")));
      // Per-plugin permission toggles (revocation applies immediately:
      // declarative handlers re-read the install record per execution).
      card.appendChild(el("h3", null, tr("pluginPermissions")));
      const requested = (rec.manifest.permissions || []).slice();
      for (const perm of [...new Set([...requested, ...(rec.grantedPermissions || [])])]) {
        const lab = el("label", "tool-chip-label");
        const cb = el("input"); cb.type = "checkbox";
        cb.checked = (rec.grantedPermissions || []).includes(perm);
        cb.setAttribute("aria-label", perm);
        cb.addEventListener("change", async () => {
          const granted = new Set(rec.grantedPermissions || []);
          if (cb.checked) granted.add(perm); else granted.delete(perm);
          await store.putPluginInstall({ ...rec, grantedPermissions: [...granted], updatedAt: new Date().toISOString() });
          statusEl.textContent = tr("pluginPermissionsUpdated");
        }, { signal });
        lab.append(cb, el("span", null, perm));
        card.appendChild(lab);
      }
      const row = el("div", "btn-row");
      const toggleBtn = el("button", "btn small", rec.enabled ? tr("disablePlugin") : tr("enablePlugin")); toggleBtn.type = "button";
      toggleBtn.setAttribute("aria-pressed", rec.enabled ? "true" : "false");
      toggleBtn.addEventListener("click", async () => {
        try { await plugins.setEnabled(rec.id, !rec.enabled); }
        catch (e) { statusEl.textContent = String((e && e.message) || e); }
        render();
      }, { signal });
      const delBtn = el("button", "btn small danger", tr("uninstallPlugin")); delBtn.type = "button";
      delBtn.addEventListener("click", async () => {
        if (!confirm(tr("uninstallPlugin") + " " + rec.id + "?")) return;
        try { await plugins.uninstall(rec.id); } catch (e) { statusEl.textContent = String((e && e.message) || e); }
        catalogCache = null; render();
      }, { signal });
      row.append(toggleBtn, delBtn);
      card.appendChild(row);
      const history = (rec.history || []).map((h) => h.action + (h.version ? " v" + h.version : "") + (h.to ? " -> v" + h.to : "") + " · " + String(h.at || "").slice(0, 16).replace("T", " ")).join("\n");
      if (history) card.appendChild(el("p", "muted plugin-meta", tr("pluginHistory") + ":\n" + history));
      const pluginAudit = audit.filter((a) => String(a.action || "").startsWith("plugin.") && a.detail && a.detail.pluginId === rec.id).slice(-5);
      for (const a of pluginAudit) {
        card.appendChild(el("p", "muted plugin-meta", String(a.at || a.createdAt || "").slice(0, 16) + " " + a.action));
      }
      root.appendChild(card);
    }

    /* ---- Repositories ---- */
    const repoCard = el("section", "card form");
    repoCard.appendChild(el("h2", null, tr("pluginRepos")));
    const repos = await plugins.listRepos();
    for (const repo of repos) {
      const item = el("div", "row-between");
      item.append(el("span", null, repo.name + " — " + repo.url));
      const del = el("button", "btn small danger", tr("deleteRepo")); del.type = "button";
      del.addEventListener("click", async () => {
        await plugins.removeRepo(repo.id);
        catalogCache = null; render();
      }, { signal });
      item.appendChild(del);
      repoCard.appendChild(item);
    }
    const repoName = el("input"); repoName.type = "text"; repoName.setAttribute("aria-label", tr("repoName"));
    const fr1 = el("label", "field"); fr1.append(el("span", null, tr("repoName")), repoName);
    const repoUrl = el("input"); repoUrl.type = "url"; repoUrl.placeholder = "repo.example.com/plugins.json";
    repoUrl.setAttribute("aria-label", tr("repoUrl"));
    const fr2 = el("label", "field"); fr2.append(el("span", null, tr("repoUrl")), repoUrl);
    const repoAdd = el("button", "btn primary", tr("addRepo")); repoAdd.type = "button";
    repoAdd.addEventListener("click", async () => {
      try {
        await plugins.addRepo({ name: repoName.value.trim(), url: repoUrl.value.trim() });
        catalogCache = null;
      } catch (e) { statusEl.textContent = String((e && e.message) || e); }
      render();
    }, { signal });
    repoCard.append(fr1, fr2, repoAdd);
    root.appendChild(repoCard);

    /* ---- Import a local package (JSON) ---- */
    const importCard = el("section", "card form");
    importCard.appendChild(el("h2", null, tr("importPackage")));
    const pkgText = el("textarea"); pkgText.rows = 5; pkgText.setAttribute("aria-label", tr("importPackage"));
    pkgText.placeholder = "{ \"manifest\": { ... }, \"signature\": \"...\" }";
    const importBtn = el("button", "btn primary", tr("installPlugin")); importBtn.type = "button";
    importBtn.addEventListener("click", async () => {
      try {
        const parsed = JSON.parse(pkgText.value);
        const pkg = parsed.manifest ? parsed : { manifest: parsed };
        await plugins.install(pkg);
        statusEl.textContent = tr("pluginInstalled") + " " + pkg.manifest.id;
        catalogCache = null;
      } catch (e) { statusEl.textContent = String((e && e.message) || e); }
      render();
    }, { signal });
    importCard.append(pkgText, importBtn);
    root.appendChild(importCard);

    root.appendChild(statusEl);
  }
  render().catch((e) => { root.textContent = String((e && e.message) || e); });
}

function routeIsPlugins() {
  try { return globalThis.FCApp && globalThis.FCApp.parseRoute(location.hash).name === "plugins"; }
  catch { return false; }
}
function ensure() {
  if (routeIsPlugins()) {
    const root = document.getElementById("plugins-root");
    if (root && (!active || active.root !== root)) {
      mountPlugins().catch((e) => {
        const r = document.getElementById("plugins-root");
        if (r) r.textContent = String((e && e.message) || e);
      });
    }
  } else if (active) {
    active.abort.abort();
    active = null;
  }
}
window.addEventListener("hashchange", ensure);
document.addEventListener("DOMContentLoaded", ensure);
ensure();
