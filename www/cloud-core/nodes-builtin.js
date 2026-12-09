// Built-in node catalog (Phase 2). registerBuiltinNodes(registry, deps)
// is additive: pre-registered custom providers always win. External
// dependencies (finance host, notify senders, poll transports) are
// injected; absent deps surface as node errors, never silent no-ops.
import { redactSecrets } from "./redact.js";

export function secureCompare(a, b) {
  const sa = String(a == null ? "" : a), sb = String(b == null ? "" : b);
  let diff = sa.length ^ sb.length;
  const len = Math.max(sa.length, sb.length);
  for (let i = 0; i < len; i++) {
    diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  }
  return diff === 0;
}

const passthrough = ({ item }) => ({ item, port: "main" });

export function registerBuiltinNodes(registry, deps = {}) {
  const { financeHost = null, notifySenders = {}, pollTransportFactory = null, mcpGateway = null } = deps;
  const reg = (type, provider) => registry.registerIfAbsent(type, provider);

  reg("trigger.manual", {
    description: "Manual trigger (run from the app or API).",
    riskClass: "read", ports: ["main"], handler: passthrough,
  });
  reg("trigger.schedule", {
    description: "Schedule trigger; materialized by the scheduler binding.",
    riskClass: "read", ports: ["main"],
    parameters: { cron: { type: "string", required: true, description: "Cron expression" } },
    handler: passthrough,
  });
  reg("trigger.webhook", {
    description: "Webhook trigger; ingress verifies the shared secret before an execution is created.",
    riskClass: "read", ports: ["main"],
    parameters: { secretRef: { type: "string", required: true, description: "Vault credential reference id for the shared secret" } },
    handler: passthrough,
  });
  reg("trigger.poll", {
    description: "Polling source with a persisted cursor.",
    riskClass: "read", ports: ["main"], external: true,
    parameters: { feedId: { type: "string", description: "Feed identifier passed to the transport" } },
    handler: async ({ item, vars, node }) => {
      if (!pollTransportFactory) throw new Error("poll transport unavailable (no pollTransportFactory configured)");
      const transport = pollTransportFactory(node);
      const cursor = vars.__pollCursor || null;
      const result = await transport.poll({ cursor, parameters: node.parameters || {} });
      vars.__pollCursor = result.cursor;
      item.json = { ...item.json, items: result.items || [], cursor: result.cursor };
      return { item, port: "main" };
    },
  });

  reg("flow.set", {
    description: "Set variables / output fields from expressions.",
    riskClass: "draft", ports: ["main"],
    parameters: { assignments: { type: "object", required: true } },
    handler: ({ item, vars, evaluate, node }) => {
      for (const [key, expr] of Object.entries(node.parameters.assignments || {})) {
        const value = typeof expr === "string" ? evaluate(expr) : expr;
        vars[key] = value;
        item.json[key] = value;
      }
      return { item, port: "main" };
    },
  });
  reg("flow.filter", {
    description: "Pass the item on 'main' when the expression is truthy, else drop to 'false'.",
    riskClass: "draft", ports: ["main", "false"],
    parameters: { expression: { type: "string", required: true } },
    handler: ({ item, evaluate, node }) => ({
      item,
      port: evaluate(node.parameters.expression) ? "main" : "false",
    }),
  });
  reg("flow.condition", {
    description: "Branch on a boolean expression ('true' / 'false' ports).",
    riskClass: "draft", ports: ["true", "false"],
    parameters: { expression: { type: "string", required: true } },
    handler: ({ item, evaluate, node }) => ({
      item,
      port: evaluate(node.parameters.expression) ? "true" : "false",
    }),
  });
  reg("flow.switch", {
    description: "Route by computed value to 'case:<value>' port, else 'default'.",
    riskClass: "draft", ports: ["case:*", "default"],
    parameters: { expression: { type: "string", required: true } },
    handler: ({ item, evaluate, node }) => ({
      item,
      port: "case:" + String(evaluate(node.parameters.expression)),
    }),
  });
  reg("flow.merge", {
    description: "Merge json/vars from the listed upstream node results (executed ones only).",
    riskClass: "draft", ports: ["main"],
    parameters: { sources: { type: "array", required: true } },
    handler: ({ item, vars, node, nodeResults }) => {
      const mergedJson = { ...item.json };
      const mergedVars = { ...vars };
      for (const sid of node.parameters.sources || []) {
        const r = nodeResults[sid];
        if (!r) continue;
        Object.assign(mergedJson, r.json || {});
        if (r.vars) Object.assign(mergedVars, r.vars);
      }
      Object.assign(vars, mergedVars);
      return { item: { json: mergedJson }, port: "main" };
    },
  });
  // flow.loop / flow.wait / logic.approve are engine-special (stateful
  // control flow); registered here so catalogs/validation know them.
  reg("flow.loop", {
    description: "Loop over a computed count with a hard maxIterations guard.",
    riskClass: "draft", ports: ["loop", "done", "error"],
    parameters: {
      countExpression: { type: "string", required: true },
      maxIterations: { type: "integer" },
    },
    handler: () => { throw new Error("flow.loop is executed by the engine core, not a handler"); },
  });
  reg("flow.wait", {
    description: "Pause execution for durationMs (resumable after expiry).",
    riskClass: "read", ports: ["main", "error"],
    parameters: { durationMs: { type: "integer", required: true } },
    handler: () => { throw new Error("flow.wait is executed by the engine core, not a handler"); },
  });
  reg("logic.approve", {
    description: "Pause until the user approves this exact payload.",
    riskClass: "sensitive", ports: ["main", "error"],
    parameters: {},
    handler: () => { throw new Error("logic.approve is executed by the engine core, not a handler"); },
  });

  reg("util.passthrough", { description: "Pass the item through unchanged.", riskClass: "draft", ports: ["main"], handler: passthrough });
  reg("util.throw", {
    description: "Always throw (error-handling drills).",
    riskClass: "draft", ports: ["main", "error"],
    parameters: { message: { type: "string" } },
    handler: ({ node }) => { throw new Error((node.parameters && node.parameters.message) || "node failed"); },
  });

  reg("finance.list_overdue", {
    description: "List overdue invoices from the finance host.",
    riskClass: "read", ports: ["main"], external: true,
    parameters: {},
    handler: async ({ item, nowIso }) => {
      if (!financeHost) throw new Error("finance host unavailable");
      const data = await financeHost.listOverdue({ nowIso });
      item.json = { ...item.json, overdue: data };
      return { item, port: "main" };
    },
  });
  reg("finance.summarize_income", {
    description: "Summarize income for a month from the finance host.",
    riskClass: "read", ports: ["main"], external: true,
    parameters: { monthExpression: { type: "string" } },
    handler: async ({ item, evaluate, node }) => {
      if (!financeHost) throw new Error("finance host unavailable");
      const month = node.parameters.monthExpression ? evaluate(node.parameters.monthExpression) : null;
      const data = await financeHost.summarizeIncome({ month });
      item.json = { ...item.json, incomeSummary: data };
      return { item, port: "main" };
    },
  });
  reg("finance.draft_invoice", {
    description: "Create a DRAFT invoice via the finance host (never sends).",
    riskClass: "draft", ports: ["main"], external: true,
    parameters: {
      clientIdExpression: { type: "string", required: true },
      currencyExpression: { type: "string", required: true },
      amountMinorExpression: { type: "string", required: true },
    },
    handler: async ({ item, evaluate, node }) => {
      if (!financeHost) throw new Error("finance host unavailable");
      const p = node.parameters;
      const draft = await financeHost.draftInvoice({
        clientId: evaluate(p.clientIdExpression),
        currency: evaluate(p.currencyExpression),
        amountMinor: evaluate(p.amountMinorExpression),
      });
      if (draft && draft.status && draft.status !== "draft") throw new Error("finance host must create drafts only");
      item.json = { ...item.json, draft };
      return { item, port: "main" };
    },
  });

  reg("notify.email", {
    description: "Send an email via the configured sender (sensitive: leaves the system).",
    riskClass: "sensitive", ports: ["main"], external: true,
    parameters: {
      toExpression: { type: "string", required: true },
      subject: { type: "string", required: true },
      bodyTemplate: { type: "string", required: true },
    },
    handler: async ({ item, evaluate, evalTemplate, node }) => {
      if (!notifySenders.email) throw new Error("email sender unavailable");
      const to = evaluate(node.parameters.toExpression);
      const subject = evalTemplate(node.parameters.subject);
      const body = redactSecrets(evalTemplate(node.parameters.bodyTemplate), []);
      await notifySenders.email({ to, subject, body });
      item.json = { ...item.json, notify: { sent: true, to } };
      return { item, port: "main" };
    },
  });
  reg("notify.push", {
    description: "Send a push notification via the configured sender.",
    riskClass: "draft", ports: ["main"], external: true,
    parameters: {
      titleTemplate: { type: "string", required: true },
      bodyTemplate: { type: "string", required: true },
    },
    handler: async ({ item, evalTemplate, node }) => {
      if (!notifySenders.push) throw new Error("push sender unavailable");
      const title = evalTemplate(node.parameters.titleTemplate);
      const body = evalTemplate(node.parameters.bodyTemplate);
      await notifySenders.push({ title, body });
      item.json = { ...item.json, notify: { sent: true } };
      return { item, port: "main" };
    },
  });
  reg("mcp.tool", {
    description: "Call a tool on a user-added MCP bridge through the gateway (policy-gated, per-tool permissions).",
    riskClass: "sensitive", ports: ["main", "error"], external: true,
    parameters: {
      bridgeIdExpression: { type: "string", required: true },
      toolNameExpression: { type: "string", required: true },
      argsExpression: { type: "string" },
    },
    handler: async ({ item, node, evaluate }) => {
      if (!mcpGateway) throw new Error("mcp gateway unavailable");
      const bridgeId = evaluate(node.parameters.bridgeIdExpression);
      const toolName = evaluate(node.parameters.toolNameExpression);
      const args = node.parameters.argsExpression ? evaluate(node.parameters.argsExpression) : {};
      const res = await mcpGateway.callTool(bridgeId, toolName, args || {}, { actor: "workflow" });
      if (res.status === "needs_approval") { const e = new Error("mcp tool needs approval"); e.code = "mcp_needs_approval"; throw e; }
      if (res.status !== "ok") { const e = new Error("mcp tool denied: " + res.reason); e.code = "mcp_denied"; throw e; }
      item.json = { ...item.json, mcpResult: { bridgeId, toolName, text: res.text } };
      return { item, port: "main" };
    },
  });
  return registry;
}
