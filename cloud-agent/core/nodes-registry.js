// Extensible node registry (Phase 2). A node provider is
// { typeVersion, description, riskClass, external, parameters, ports, handler }
// where `parameters` is the unified schema descriptor that drives
// validation now and the Visual Builder inspector forms later:
//   { field: { type: "string|number|integer|boolean|enum|object|array",
//              required?: boolean, enum?: [...], description? } }
// Handlers receive ctx { node, item, vars, loop, evaluate, evalTemplate,
// nodeResults, nowIso, redact } and return { item, port?, secrets? }.

export class NodeParamError extends Error {
  constructor(message) { super(message); this.name = "NodeParamError"; this.code = "invalid_params"; }
}

function typeMatches(value, type) {
  switch (type) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "enum": return true; // checked against enum list separately
    case "object": return !!value && typeof value === "object" && !Array.isArray(value);
    case "array": return Array.isArray(value);
    default: return true;
  }
}

export function validateNodeParams(node, provider) {
  const schema = (provider && provider.parameters) || {};
  const params = node.parameters || {};
  for (const [field, def] of Object.entries(schema)) {
    const value = params[field];
    if (value === undefined || value === null) {
      if (def.required) throw new NodeParamError("node " + node.id + ": missing required parameter '" + field + "'");
      continue;
    }
    if (def.type && def.type !== "enum" && !typeMatches(value, def.type)) {
      throw new NodeParamError("node " + node.id + ": parameter '" + field + "' must be " + def.type);
    }
    if (def.enum && !def.enum.includes(value)) {
      throw new NodeParamError("node " + node.id + ": parameter '" + field + "' must be one of " + def.enum.join("|"));
    }
  }
}

export function isPortAllowed(provider, port) {
  const ports = (provider && provider.ports) || ["main"];
  return ports.some((p) => p === port || (p.endsWith(":*") && port.startsWith(p.slice(0, -1))));
}

export function createNodeRegistry() {
  const providers = new Map();
  const registry = {
    unregister(type) { providers.delete(type); },
    register(type, provider) {
      if (!type || !provider || typeof provider.handler !== "function") {
        throw new Error("node provider registration requires type + handler");
      }
      providers.set(type, {
        typeVersion: 1, description: "", riskClass: "draft", external: false,
        parameters: {}, ports: ["main"], ...provider, type,
      });
      return registry;
    },
    registerIfAbsent(type, provider) {
      if (!providers.has(type)) registry.register(type, provider);
      return registry;
    },
    get(type) { return providers.get(type) || null; },
    has(type) { return providers.has(type); },
    handlerFor(type) { const p = providers.get(type); return p ? p.handler : null; },
    list() {
      return [...providers.values()].map(({ handler, ...rest }) => JSON.parse(JSON.stringify(rest)));
    },
  };
  return registry;
}
