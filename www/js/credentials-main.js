// Credentials management screen (Phase 9). Mounts on #/credentials
// into #credentials-root. Metadata only in the UI: secret values are
// write-only inputs (never re-displayed), and every action goes
// through the unified Credential Gateway over the local store.
import { createCredentialGateway, createPolicy, createVault } from "../cloud-core/index.js";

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

async function mountCredentials() {
  const root = document.getElementById("credentials-root");
  if (!root || !globalThis.FCBuilderModel) return;
  if (active && active.abort) active.abort.abort();
  const controller = new AbortController();
  active = { root, abort: controller };
  const signal = controller.signal;
  const store = globalThis.FCBuilderModel.createLocalStore(localStorage);
  const vault = await createVaultIfAvailable(store);
  const policy = createPolicy({ hashFn: sha256Hex });
  const gateway = vault ? createCredentialGateway({ store, vault, policy, hashFn: sha256Hex }) : null;
  const statusEl = el("p", "muted", ""); statusEl.setAttribute("role", "status");

  function field(labelKey, input) {
    const wrap = el("label", "field");
    wrap.append(el("span", null, tr(labelKey)), input);
    return wrap;
  }

  async function render() {
    if (controller.signal.aborted) return;
    root.replaceChildren();
    if (!gateway) {
      root.appendChild(el("p", "card muted", tr("secureStoreUnavailable")));
      root.appendChild(statusEl);
      return;
    }
    const defs = await gateway.listCredentials({}).catch(() => []);
    const formCard = el("section", "card form");
    formCard.appendChild(el("h2", null, tr("addCredential")));
    const labelInp = el("input"); labelInp.type = "text"; labelInp.setAttribute("aria-label", tr("credLabel"));
    const kindSel = el("select"); kindSel.setAttribute("aria-label", tr("credOwnerKind"));
    for (const k of ["ai", "mcp", "plugin", "trigger", "user"]) { const o = el("option", null, k); o.value = k; kindSel.appendChild(o); }
    const ownerSeq = { ai: "agent", mcp: "bridge", plugin: "plugin", trigger: "trigger:manual", user: "user" };
    const ownerInp = el("input"); ownerInp.type = "text"; ownerInp.placeholder = "agent-1";
    const typeSel = el("select"); typeSel.setAttribute("aria-label", tr("credType"));
    for (const t of ["api_key", "oauth_access_token", "oauth_refresh_token", "oauth_client_secret", "webhook_signing_secret", "service_credential", "custom"]) {
      const o = el("option", null, t); o.value = t; typeSel.appendChild(o);
    }
    const providerInp = el("input"); providerInp.type = "text"; providerInp.placeholder = "openai";
    const scopeInp = el("input"); scopeInp.type = "text"; scopeInp.placeholder = "ai:use";
    const secretInp = el("input"); secretInp.type = "password"; secretInp.autocomplete = "off";
    secretInp.setAttribute("aria-label", tr("credValue"));
    const addBtn = el("button", "btn primary", tr("addCredential")); addBtn.type = "button";
    addBtn.addEventListener("click", async () => {
      try {
        const ownerId = ownerInp.value.trim() || (ownerSeq[kindSel.value] || "owner") + "-" + Date.now().toString(36);
        await gateway.createCredential({
          ownerKind: kindSel.value, ownerId, label: labelInp.value.trim(),
          plaintext: secretInp.value, providerId: providerInp.value.trim() || null,
          type: typeSel.value, scope: scopeInp.value.trim() || null,
        });
        secretInp.value = "";
        statusEl.textContent = tr("credSaved");
      } catch (e) { statusEl.textContent = String((e && e.message) || e); }
      render();
    }, { signal });
    formCard.append(
      field("credLabel", labelInp), field("credOwnerKind", kindSel), field("credOwnerId", ownerInp),
      field("credType", typeSel), field("providerId", providerInp), field("credScope", scopeInp),
      field("credValue", secretInp), addBtn,
    );
    root.appendChild(formCard);

    if (!defs.length) root.appendChild(el("p", "card muted", tr("noCredentials")));
    for (const def of defs) {
      const card = el("section", "card");
      const head = el("div", "row-between");
      head.append(el("strong", null, def.label || def.id), el("span", "pill pill-draft", def.status || "active"));
      card.appendChild(head);
      card.appendChild(el("p", "muted plugin-meta",
        def.ownerKind + ":" + def.ownerId + " · " + (def.providerId || "—") + " · " + (def.type || "—") +
        (def.scope ? " · " + def.scope : "") +
        "\n" + tr("credCreated") + ": " + String(def.createdAt || "").slice(0, 16).replace("T", " ") +
        (def.expiresAt ? " · " + tr("credExpires") + ": " + String(def.expiresAt).slice(0, 10) : "") +
        " · v" + (def.version || 1) + " · " + tr("credUses") + ": " + (def.useCount || 0) +
        (def.hint ? " · ••••" + def.hint : "")));
      const row = el("div", "btn-row");
      const rotateBtn = el("button", "btn small", tr("rotateCredential")); rotateBtn.type = "button";
      rotateBtn.addEventListener("click", async () => {
        try {
          await gateway.rotateCredential(def.id, { ownerKind: def.ownerKind, ownerId: def.ownerId });
          statusEl.textContent = tr("credRotated");
        } catch (e) { statusEl.textContent = String((e && e.message) || e); }
        render();
      }, { signal });
      const revokeBtn = el("button", "btn small", tr("revokeCredential")); revokeBtn.type = "button";
      revokeBtn.addEventListener("click", async () => {
        try { await gateway.revokeCredential(def.id, { ownerKind: def.ownerKind, ownerId: def.ownerId }); }
        catch (e) { statusEl.textContent = String((e && e.message) || e); }
        render();
      }, { signal });
      const delBtn = el("button", "btn small danger", tr("deleteCredential")); delBtn.type = "button";
      delBtn.addEventListener("click", async () => {
        if (!confirm(tr("deleteCredential") + " " + (def.label || def.id) + "?")) return;
        try { await gateway.deleteCredential(def.id, { ownerKind: def.ownerKind, ownerId: def.ownerId }); }
        catch (e) { statusEl.textContent = String((e && e.message) || e); }
        render();
      }, { signal });
      row.append(rotateBtn, revokeBtn, delBtn);
      card.appendChild(row);
      const history = await gateway.usageHistory(def.id, { limit: 5 }).catch(() => []);
      for (const h of history) {
        card.appendChild(el("p", "muted plugin-meta", String(h.at || "").slice(0, 16) + " " + h.action + " · " + (h.actor || "")));
      }
      root.appendChild(card);
    }
    root.appendChild(statusEl);
  }
  render().catch((e) => { root.textContent = String((e && e.message) || e); });
}

function routeIsCredentials() {
  try { return globalThis.FCApp && globalThis.FCApp.parseRoute(location.hash).name === "credentials"; }
  catch { return false; }
}
function ensure() {
  if (routeIsCredentials()) {
    const root = document.getElementById("credentials-root");
    if (root && (!active || active.root !== root)) {
      mountCredentials().catch((e) => {
        const r = document.getElementById("credentials-root");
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
