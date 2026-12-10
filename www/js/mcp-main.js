// MCP Servers management screen (Phase 6). Mounts on #/mcp into the
// classic shell's #mcp-root. Bridge records live in the same local
// store the gateway uses (fcw1); test/discover runs through the
// browser fetch transport (foreground, device network). The
// authoritative SDK gateway runs in the user's cloud worker.
import { createMcpGateway, createPolicy, createVault } from "../cloud-core/index.js";
import { createFetchTransportFactory, browserDnsResolver, isLocalOrigin, isLoopbackHttpUrl } from "./mcp-browser-transport.js";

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
      return {
        nonceB64: btoa(String.fromCharCode(...nonce)),
        ciphertextB64: btoa(String.fromCharCode(...new Uint8Array(ct))),
      };
    },
    async decrypt({ nonceB64, ciphertextB64 }) {
      const dec = (b64) => { const bin = atob(b64); const o = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) o[i] = bin.charCodeAt(i); return o; };
      const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: dec(nonceB64) }, await key(), dec(ciphertextB64));
      return new TextDecoder().decode(pt);
    },
  };
}

async function createGateway(store) {
  let vault = null;
  try {
    const secure = secureStore();
    if (secure) {
      let keyRes = await secure.getSecret({ key: "vaultMasterKey" });
      let key = keyRes && keyRes.value;
      if (!key) {
        const buf = new Uint8Array(32);
        crypto.getRandomValues(buf);
        key = btoa(String.fromCharCode(...buf));
        await secure.setSecret({ key: "vaultMasterKey", value: key });
      }
      vault = createVault({ store, cryptoAdapter: createWebCryptoAdapter(key) });
    }
  } catch { vault = null; }
  const policy = createPolicy({ hashFn: sha256Hex });
  const localOrigin = isLocalOrigin();
  return createMcpGateway({
    store, vault, policy,
    transportFactory: createFetchTransportFactory({ fetchFn: (u, o) => fetch(u, o), allowLoopbackHttp: localOrigin }),
    resolver: browserDnsResolver,
    allowPrivateHostsForTest: localOrigin,
  });
}

async function mountMcp() {
  const root = document.getElementById("mcp-root");
  if (!root || !globalThis.FCBuilderModel) return;
  if (active && active.abort) active.abort.abort();
  const controller = new AbortController();
  active = { root, abort: controller };
  const signal = controller.signal;
  const store = globalThis.FCBuilderModel.createLocalStore(localStorage);
  const gateway = await createGateway(store);
  const vault = gateway._vaultForUi || null;
  const statusEl = el("p", "muted", ""); statusEl.setAttribute("role", "status");

  async function render() {
    if (controller.signal.aborted) return;
    root.replaceChildren();
    const bridges = await store.listBridges();

    const formCard = el("section", "card form");
    formCard.appendChild(el("h2", null, tr("addServer")));
    const nameInput = el("input"); nameInput.type = "text"; nameInput.setAttribute("aria-label", tr("serverName"));
    const f1 = el("label", "field"); f1.append(el("span", null, tr("serverName")), nameInput);
    const urlInput = el("input"); urlInput.type = "url"; urlInput.placeholder = "mcp.example.com/mcp";
    urlInput.setAttribute("aria-label", tr("serverUrl"));
    const f2 = el("label", "field"); f2.append(el("span", null, tr("serverUrl")), urlInput);
    const authSel = el("select"); authSel.setAttribute("aria-label", tr("authKind"));
    for (const k of ["none", "api_key", "oauth"]) {
      const o = el("option", null, k); o.value = k; authSel.appendChild(o);
    }
    const f3 = el("label", "field"); f3.append(el("span", null, tr("authKind")), authSel);
    const credInput = el("input"); credInput.type = "password"; credInput.autocomplete = "off";
    credInput.setAttribute("aria-label", tr("pasteToken"));
    const f4 = el("label", "field"); f4.append(el("span", null, tr("pasteToken")), credInput);
    const addBtn = el("button", "btn primary", tr("addServer")); addBtn.type = "button";
    addBtn.addEventListener("click", async () => {
      const url = urlInput.value.trim();
      if (!url) return;
      try {
        let bridge;
        if (isLoopbackHttpUrl(url) && isLocalOrigin()) {
          bridge = {
            id: "bridge_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8),
            name: nameInput.value.trim() || new URL(url).hostname, url: new URL(url).toString(),
            trustTier: "L0_unverified", authKind: authSel.value, credentialId: null,
            enabled: true, status: "pending_test", lastTestAt: null, lastError: null,
            createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
          };
          await store.putBridge(bridge);
        } else {
          bridge = await gateway.registerBridge({ name: nameInput.value.trim() || undefined, url, authKind: authSel.value });
        }
        const credValue = credInput.value.trim();
        if (credValue && authSel.value === "api_key") {
          // Vault is recreated inside gateway closure; use store-level
          // credential via a fresh vault from the same master key path
          // is overkill here: keep the key only when a vault exists.
          const v = await createGatewayVault(store);
          if (v) {
            const cred = await v.put("mcp", bridge.id, "bridge key", credValue);
            await store.putBridge({ ...(await store.getBridge(bridge.id)), credentialId: cred.id });
          } else {
            statusEl.textContent = tr("secureStoreUnavailable");
          }
          credInput.value = "";
        }
        render();
      } catch (e) {
        statusEl.textContent = String((e && e.message) || e);
      }
    }, { signal });
    formCard.append(f1, f2, f3, f4, addBtn);
    root.appendChild(formCard);

    if (!bridges.length) root.appendChild(el("p", "card muted", tr("noServers")));
    for (const bridge of bridges) {
      const card = el("section", "card");
      const head = el("div", "row-between");
      head.append(el("strong", null, bridge.name), el("span", "pill pill-draft", bridge.status || ""));
      const urlP = el("p", "muted mcp-url", bridge.url);
      const meta = el("p", "muted", (bridge.trustTier || "") + " · " + (bridge.authKind || "none") + (bridge.lastTestAt ? " · " + String(bridge.lastTestAt).slice(0, 16).replace("T", " ") : ""));
      card.append(head, urlP, meta);
      if (bridge.lastError) {
        const ae = el("p", "muted", bridge.lastError);
        card.appendChild(ae);
      }
      const row = el("div", "btn-row");
      const testBtn = el("button", "btn small", tr("testConnection")); testBtn.type = "button";
      testBtn.addEventListener("click", async () => {
        statusEl.textContent = tr("testConnection") + "…";
        const res = await gateway.testConnection(bridge.id);
        statusEl.textContent = res.ok
          ? tr("connectionOk") + " · tools:" + res.toolCount + " resources:" + res.resourceCount + " prompts:" + res.promptCount
          : String(res.error || "");
        render();
      }, { signal });
      const toggleBtn = el("button", "btn small", bridge.enabled ? tr("disableBridge") : tr("enableBridge")); toggleBtn.type = "button";
      toggleBtn.setAttribute("aria-pressed", bridge.enabled ? "true" : "false");
      toggleBtn.addEventListener("click", async () => {
        await gateway.setBridgeEnabled(bridge.id, !bridge.enabled);
        render();
      }, { signal });
      const delBtn = el("button", "btn small danger", tr("deleteBridge")); delBtn.type = "button";
      delBtn.addEventListener("click", async () => {
        if (!confirm(tr("deleteBridge") + " " + bridge.name + "?")) return;
        await gateway.deleteBridge(bridge.id);
        render();
      }, { signal });
      row.append(testBtn, toggleBtn, delBtn);
      card.appendChild(row);

      const disc = await store.getDiscovery(bridge.id);
      if (disc) {
        const perms = await store.listToolPermissions(bridge.id);
        const permByTool = Object.fromEntries(perms.map((p) => [p.toolName, p]));
        if ((disc.tools || []).length) {
          card.appendChild(el("h3", null, tr("toolsList")));
          for (const tool of disc.tools) {
            const perm = permByTool[tool.name];
            const lab = el("label", "tool-chip-label");
            const cb = el("input"); cb.type = "checkbox"; cb.checked = !!(perm && perm.enabled);
            cb.setAttribute("aria-label", tool.name);
            cb.addEventListener("change", async () => {
              await gateway.setToolEnabled(bridge.id, tool.name, cb.checked);
            }, { signal });
            lab.append(cb, el("span", null, tool.name + (perm ? " · " + perm.riskClass : "")));
            card.appendChild(lab);
          }
        }
        if ((disc.resources || []).length) {
          card.appendChild(el("h3", null, tr("resourcesList")));
          for (const r of disc.resources) card.appendChild(el("p", "muted", r.uri + " — " + (r.name || "")));
        }
        if ((disc.prompts || []).length) {
          card.appendChild(el("h3", null, tr("promptsList")));
          for (const p of disc.prompts) card.appendChild(el("p", "muted", p.name));
        }
      }
      root.appendChild(card);
    }
    root.appendChild(statusEl);
  }
  render();
}

async function createGatewayVault(store) {
  // Rebuilds the same vault createGateway uses (shared master key in
  // the secure store), for saving a bridge credential at add time.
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

function routeIsMcp() {
  try { return globalThis.FCApp && globalThis.FCApp.parseRoute(location.hash).name === "mcp"; }
  catch { return false; }
}
function ensure() {
  if (routeIsMcp()) {
    const root = document.getElementById("mcp-root");
    if (root && (!active || active.root !== root)) {
      mountMcp().catch((e) => {
        const r = document.getElementById("mcp-root");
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
