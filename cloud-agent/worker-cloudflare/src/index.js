// Cloudflare Worker entry (Phase-0 skeleton).
// Handlers: fetch (/health), queue (run claimed ping tasks), scheduled
// (materialize due schedules + lease reaping happens inside claimNext).
// Real D1/Queue bindings come from env in a deployed account; locally
// (tests) env.MEMORY_STORE can inject the in-memory adapter.
import { InMemoryStore } from "../../core/store-memory.js";
import { createVault } from "../../core/vault.js";
import { createTaskService } from "../../core/tasks.js";
import { createPolicy } from "../../core/policy.js";
import { createMcpGateway } from "../../core/mcp-gateway.js";
import { D1Store } from "./d1-store.js";

export const WORKER_VERSION = "phase0-skeleton";

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function createWebCryptoAdapter(masterKeyB64) {
  let keyPromise = null;
  async function key() {
    if (!keyPromise) {
      keyPromise = crypto.subtle.importKey("raw", b64ToBytes(masterKeyB64), "AES-GCM", false, ["encrypt", "decrypt"]);
    }
    return keyPromise;
  }
  return {
    async encrypt(plaintext, _keyVersion = 1) {
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, await key(), new TextEncoder().encode(String(plaintext)));
      return {
        nonceB64: btoa(String.fromCharCode(...nonce)),
        ciphertextB64: btoa(String.fromCharCode(...new Uint8Array(ct))),
      };
    },
    async decrypt({ nonceB64, ciphertextB64 }, _keyVersion = 1) {
      const pt = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: b64ToBytes(nonceB64) }, await key(), b64ToBytes(ciphertextB64));
      return new TextDecoder().decode(pt);
    },
  };
}

export function createCore(env = {}) {
  const store = env.DB ? new D1Store(env.DB) : (env.MEMORY_STORE || new InMemoryStore());
  const vault = env.MASTER_KEY_B64 ? createVault({ store, cryptoAdapter: createWebCryptoAdapter(env.MASTER_KEY_B64) }) : null;
  const policy = createPolicy({ hashFn: sha256Hex });
  const tasks = createTaskService({ store });
  const gateway = createMcpGateway({
    store, vault, policy,
    transportFactory: () => { throw new Error("MCP transport is wired in Phase 3 (not in the Phase-0 skeleton)"); },
    resolver: async () => [{ address: "93.184.216.34", ttl: 300 }],
  });
  return { store, vault, policy, tasks, gateway };
}

const TASK_HANDLERS = {
  ping: async () => ({ pong: true }),
};

async function runClaimed(core, workerId) {
  const claimed = await core.tasks.claimNext({ workerId, leaseSeconds: 30 });
  if (!claimed) return null;
  const { task, claimedVersion } = claimed;
  const handler = TASK_HANDLERS[task.type];
  try {
    if (!handler) throw new Error("unknown task type: " + task.type);
    const result = await handler(task.payload || {});
    await core.tasks.complete(task.id, claimedVersion, result);
    return { taskId: task.id, status: "succeeded" };
  } catch (e) {
    await core.tasks.fail(task.id, claimedVersion, e);
    return { taskId: task.id, status: "failed" };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, adapter: "cloudflare", version: WORKER_VERSION });
    }
    return Response.json({ error: "not_found" }, { status: 404 });
  },
  async queue(batch, env) {
    const core = createCore(env);
    for (const _msg of batch.messages || []) {
      await runClaimed(core, "cf-queue");
    }
  },
  async scheduled(_event, env) {
    const core = createCore(env);
    await core.tasks.materializeSchedules();
    await runClaimed(core, "cf-cron");
  },
};
