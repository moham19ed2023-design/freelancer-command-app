// AI provider adapters (BYOK). The runtime depends only on the narrow
// chat({model, messages, tools, apiKey}) interface, so new providers
// register without touching agent code. API keys arrive per-call from
// the vault and are never logged.

export function createMockProvider(script) {
  const queue = Array.isArray(script) ? script.slice() : null;
  const calls = [];
  return {
    id: "mock",
    calls,
    async chat({ model, messages, tools, apiKey }) {
      const callIndex = calls.length;
      calls.push({ model, messages: JSON.parse(JSON.stringify(messages || [])), toolNames: (tools || []).map((t) => t.name), hasApiKey: !!apiKey });
      let resp;
      if (typeof script === "function") resp = await script({ messages, tools, model, callIndex });
      else if (queue && queue.length) resp = queue.shift();
      else resp = { text: "mock response" };
      return {
        text: resp.text || "",
        toolCalls: resp.toolCalls || [],
        usage: resp.usage || { tokensIn: 10, tokensOut: 5, costMicros: 100 },
      };
    },
  };
}

export function createOpenAiCompatibleProvider({
  fetchFn, apiKeyProvider = null, baseUrl = "https://api.openai.com/v1",
  costPerTokenInMicros = 0, costPerTokenOutMicros = 0, timeoutMs = 30000, name = "openai-compatible",
} = {}) {
  if (typeof fetchFn !== "function") throw new Error("openai provider requires fetchFn");
  return {
    id: name,
    async chat({ model, messages, tools, apiKey }) {
      const key = apiKey || (apiKeyProvider ? await apiKeyProvider() : null);
      if (!key) { const e = new Error("missing_api_key"); e.code = "missing_api_key"; throw e; }
      const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = controller && timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : null;
      try {
        const payload = {
          model: model || "gpt-4o-mini",
          messages,
          temperature: 0,
        };
        if (tools && tools.length) {
          payload.tools = tools.map((t) => ({
            type: "function",
            function: { name: t.name, description: t.description || "", parameters: t.parameters || { type: "object", properties: {} } },
          }));
          payload.tool_choice = "auto";
        }
        const res = await fetchFn(baseUrl.replace(/\/$/, "") + "/chat/completions", {
          method: "POST",
          headers: { authorization: "Bearer " + key, "content-type": "application/json" },
          body: JSON.stringify(payload),
          signal: controller ? controller.signal : undefined,
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          const msg = String((data && data.error && data.error.message) || ("HTTP " + res.status)).split(key).join("[REDACTED]");
          const e = new Error("provider_error " + res.status + ": " + msg);
          e.code = "provider_error";
          throw e;
        }
        const message = (data.choices && data.choices[0] && data.choices[0].message) || {};
        const toolCalls = (message.tool_calls || []).map((tc) => {
          let args = {};
          try { args = JSON.parse(tc.function.arguments || "{}"); }
          catch { const e = new Error("invalid_tool_arguments from provider"); e.code = "invalid_tool_arguments"; throw e; }
          return { id: tc.id, name: tc.function.name, args };
        });
        const tokensIn = (data.usage && data.usage.prompt_tokens) || 0;
        const tokensOut = (data.usage && data.usage.completion_tokens) || 0;
        return {
          text: message.content || "",
          toolCalls,
          usage: { tokensIn, tokensOut, costMicros: Math.round(tokensIn * costPerTokenInMicros + tokensOut * costPerTokenOutMicros) },
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}

export function createProviderRegistry() {
  const providers = new Map();
  const registry = {
    register(id, adapter) {
      if (!id || !adapter || typeof adapter.chat !== "function") throw new Error("provider registration requires id + chat()");
      providers.set(id, adapter);
      return registry;
    },
    get(id) { return providers.get(id) || null; },
    list() { return [...providers.keys()]; },
  };
  return registry;
}
