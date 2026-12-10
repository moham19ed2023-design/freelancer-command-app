// Agents management screen (Phase 5). Mounts on #/agents into the
// classic shell's #agents-root. Uses the canonical cloud-core
// registry over the builder LocalStorageStore (fcw1), so agents
// created here are the same records the runtime executes.
import { createAgentRegistry, specialistDefinitions, AGENT_TOOL_CATALOG } from "../cloud-core/index.js";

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
function specLabel(spec) {
  const key = "spec_" + spec;
  const v = tr(key);
  return v !== key ? v : spec;
}

async function mountAgents() {
  const root = document.getElementById("agents-root");
  if (!root || !globalThis.FCBuilderModel) return;
  if (active && active.abort) active.abort.abort();
  const controller = new AbortController();
  active = { root, abort: controller };
  const signal = controller.signal;
  const store = globalThis.FCBuilderModel.createLocalStore(localStorage);
  const registry = createAgentRegistry({ store, now: () => new Date().toISOString() });
  if (!(await registry.list()).length) await registry.seedSpecialists();

  async function render() {
    if (controller.signal.aborted) return;
    root.replaceChildren();
    const agents = await registry.list();
    const audit = await store.listAudit({ limit: 500 });

    const formCard = el("section", "card form");
    formCard.appendChild(el("h2", null, tr("agentNew")));
    const nameInput = el("input"); nameInput.type = "text"; nameInput.required = true;
    nameInput.setAttribute("aria-label", tr("agentName") || tr("name"));
    const f1 = el("label", "field"); f1.append(el("span", null, tr("name")), nameInput);
    const specSel = el("select"); specSel.setAttribute("aria-label", tr("agentSpecialty"));
    for (const spec of [...new Set(specialistDefinitions().map((d) => d.specialty))]) {
      const o = el("option", null, specLabel(spec)); o.value = spec; specSel.appendChild(o);
    }
    const f2 = el("label", "field"); f2.append(el("span", null, tr("agentSpecialty")), specSel);
    const provSel = el("select"); provSel.setAttribute("aria-label", tr("agentProvider"));
    for (const pid of ["mock", "openai-compatible"]) {
      const o = el("option", null, pid); o.value = pid; provSel.appendChild(o);
    }
    const f3 = el("label", "field"); f3.append(el("span", null, tr("agentProvider")), provSel);
    const modelInput = el("input"); modelInput.type = "text"; modelInput.setAttribute("aria-label", tr("agentModel"));
    const f4 = el("label", "field"); f4.append(el("span", null, tr("agentModel")), modelInput);
    const memSel = el("select"); memSel.setAttribute("aria-label", tr("agentMemory"));
    for (const scope of ["task", "user", "none"]) {
      const o = el("option", null, scope); o.value = scope; memSel.appendChild(o);
    }
    const f5 = el("label", "field"); f5.append(el("span", null, tr("agentMemory")), memSel);
    const budgetInput = el("input"); budgetInput.type = "number"; budgetInput.min = "0";
    budgetInput.setAttribute("aria-label", tr("agentBudget"));
    const f6 = el("label", "field"); f6.append(el("span", null, tr("agentBudget")), budgetInput);
    const toolsWrap = el("div", "field agent-tools");
    toolsWrap.appendChild(el("span", null, tr("agentTools")));
    const toolChecks = [];
    for (const toolName of Object.keys(AGENT_TOOL_CATALOG)) {
      const lab = el("label", "tool-chip-label");
      const cb = el("input"); cb.type = "checkbox"; cb.value = toolName;
      cb.setAttribute("aria-label", toolName);
      lab.append(cb, el("span", null, toolName));
      toolChecks.push(cb);
      toolsWrap.appendChild(lab);
    }
    const createBtn = el("button", "btn primary", tr("agentNew")); createBtn.type = "button";
    createBtn.addEventListener("click", async () => {
      const name = nameInput.value.trim();
      if (!name) return;
      const budgetRaw = parseInt(budgetInput.value, 10);
      await registry.register({
        name, specialty: specSel.value, providerId: provSel.value,
        model: modelInput.value.trim() || null,
        toolAllowlist: toolChecks.filter((c) => c.checked).map((c) => c.value),
        budget: Number.isFinite(budgetRaw) && budgetRaw > 0 ? { maxCostMicrosPerTask: budgetRaw } : {},
        memoryScope: memSel.value,
      });
      render();
    }, { signal });
    formCard.append(f1, f2, f3, f4, f5, f6, toolsWrap, createBtn);
    root.appendChild(formCard);

    if (!agents.length) {
      root.appendChild(el("p", "card muted", tr("noAgents")));
      return;
    }
    for (const agent of agents) {
      const card = el("section", "card agent-card");
      const head = el("div", "row-between");
      const title = el("strong", null, agent.name);
      const badge = el("span", "pill " + (agent.enabled ? "pill-paid" : "pill-archived"), agent.enabled ? tr("enableAgent") : tr("disableAgent"));
      head.append(title, badge);
      const meta = el("p", "muted", specLabel(agent.specialty) + " · " + agent.providerId + (agent.model ? " · " + agent.model : ""));
      card.append(head, meta);
      if ((agent.toolAllowlist || []).length) {
        const chips = el("div", "agent-tools");
        for (const t of agent.toolAllowlist) chips.appendChild(el("span", "tool-chip", t));
        card.appendChild(chips);
      }
      const runs = audit.filter((a) => a.detail && a.detail.agentId === agent.id);
      const runsP = el("p", "muted", tr("agentRuns") + ": " + runs.length);
      card.appendChild(runsP);
      if (runs.length) {
        const ul = el("ul", "builder-errors");
        for (const r of runs.slice(-3).reverse()) {
          ul.appendChild(el("li", "muted", String(r.at || "").slice(0, 16).replace("T", " ") + " · " + r.action));
        }
        card.appendChild(ul);
      }
      const toggle = el("button", "btn small", agent.enabled ? tr("disableAgent") : tr("enableAgent"));
      toggle.type = "button";
      toggle.setAttribute("aria-pressed", agent.enabled ? "true" : "false");
      toggle.addEventListener("click", async () => {
        await registry.setEnabled(agent.id, !agent.enabled);
        render();
      }, { signal });
      card.appendChild(toggle);
      root.appendChild(card);
    }
  }
  render();
}

function routeIsAgents() {
  try { return globalThis.FCApp && globalThis.FCApp.parseRoute(location.hash).name === "agents"; }
  catch { return false; }
}
function ensure() {
  if (routeIsAgents()) {
    const root = document.getElementById("agents-root");
    if (root && (!active || active.root !== root)) {
      mountAgents().catch((e) => {
        const r = document.getElementById("agents-root");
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
