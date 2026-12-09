// Task lifecycle service over the repository interface: idempotent
// enqueue, leased claims with fencing, checkpoints, retry/DLQ, cancel,
// deterministic schedule materialization. All time comes from the
// injected clock so tests are deterministic.
import { FencedError, UniqueViolation } from "./contracts.js";
import { backoffMs, newId } from "./util.js";
import { redactValue } from "./redact.js";

export async function appendAudit(store, entry, { now = () => new Date().toISOString(), secrets = [] } = {}) {
  const row = {
    id: newId("audit"),
    at: now(),
    actor: entry.actor || "system",
    action: entry.action || "",
    taskId: entry.taskId || null,
    bridgeId: entry.bridgeId || null,
    detail: entry.detail ? redactValue(entry.detail, secrets) : null,
  };
  await store.appendAudit(row);
  return row;
}

export function createTaskService({ store, now = () => new Date().toISOString() }) {
  const iso = (ms) => new Date(ms).toISOString();
  const nowMs = () => Date.parse(now());

  async function findByIdempotency(userId, key) {
    const all = await store.listTasks({ limit: 1000 });
    return all.find((t) => t.userId === userId && t.idempotencyKey === key) || null;
  }

  async function conditional(id, claimedVersion, patch) {
    const updated = await store.updateTaskIfVersion(id, claimedVersion, { ...patch, updatedAt: now() });
    if (!updated) throw new FencedError("task " + id + " fencing lost (stale worker)");
    return updated;
  }

  return {
    async enqueue({ userId, type, payload = {}, idempotencyKey, scheduledAt = null, maxAttempts = 3 }) {
      if (!idempotencyKey) throw new Error("idempotencyKey is required");
      const existing = await findByIdempotency(userId, idempotencyKey);
      if (existing) return { task: existing, created: false };
      const at = now();
      const task = {
        id: newId("task"), userId, type, payload,
        status: scheduledAt && Date.parse(scheduledAt) > nowMs() ? "queued" : "queued",
        scheduledAt: scheduledAt || at,
        idempotencyKey, attempts: 0, maxAttempts,
        version: 1, leaseOwner: null, leaseExpiresAt: null,
        checkpoint: { steps: {} },
        result: null, error: null, approvalId: null,
        createdAt: at, updatedAt: at,
      };
      try {
        const created = await store.insertTask(task);
        await appendAudit(store, { actor: "user", action: "task.enqueued", taskId: task.id, detail: { type, idempotencyKey } }, { now });
        return { task: created, created: true };
      } catch (e) {
        if (e instanceof UniqueViolation) {
          const again = await findByIdempotency(userId, idempotencyKey);
          if (again) return { task: again, created: false };
        }
        throw e;
      }
    },

    async claimNext({ workerId, leaseSeconds = 30 }) {
      const at = now(), atMs = nowMs();
      const candidates = [
        ...(await store.listTasks({ status: "queued", limit: 100 })),
        ...(await store.listTasks({ status: "running", limit: 100 })),
      ].filter((t) => Date.parse(t.scheduledAt) <= atMs && (!t.leaseExpiresAt || Date.parse(t.leaseExpiresAt) <= atMs));
      for (const cand of candidates) {
        const updated = await store.updateTaskIfVersion(cand.id, cand.version, {
          status: "running", leaseOwner: workerId,
          leaseExpiresAt: iso(atMs + leaseSeconds * 1000), updatedAt: at,
        });
        if (updated) return { task: updated, claimedVersion: updated.version };
      }
      return null;
    },

    async claimTask(taskId, { workerId, leaseSeconds = 30 }) {
      const cur = await store.getTask(taskId);
      if (!cur) return null;
      const atMs = nowMs();
      const claimable = cur.status === "queued" && Date.parse(cur.scheduledAt) <= atMs
        || (cur.status === "running" && cur.leaseExpiresAt && Date.parse(cur.leaseExpiresAt) <= atMs);
      if (!claimable) return null;
      const updated = await store.updateTaskIfVersion(taskId, cur.version, {
        status: "running", leaseOwner: workerId,
        leaseExpiresAt: iso(atMs + leaseSeconds * 1000), updatedAt: now(),
      });
      return updated ? { task: updated, claimedVersion: updated.version } : null;
    },

    async requeue(taskId) {
      for (let i = 0; i < 5; i++) {
        const cur = await store.getTask(taskId);
        if (!cur) return null;
        if (cur.status !== "waiting_approval") return cur;
        const updated = await store.updateTaskIfVersion(taskId, cur.version, {
          status: "queued", leaseOwner: null, leaseExpiresAt: null, updatedAt: now(),
        });
        if (updated) return updated;
      }
      throw new FencedError("requeue raced repeatedly");
    },

    async heartbeat(id, claimedVersion, leaseSeconds = 30) {
      return conditional(id, claimedVersion, { leaseExpiresAt: iso(nowMs() + leaseSeconds * 1000) });
    },

    async checkpoint(id, claimedVersion, stepId, result) {
      const cur = await store.getTask(id);
      if (!cur) throw new FencedError("task missing");
      if (cur.checkpoint && cur.checkpoint.steps && stepId in cur.checkpoint.steps) {
        return { skipped: true, task: cur };
      }
      const steps = { ...(cur.checkpoint ? cur.checkpoint.steps : {}), [stepId]: result };
      const updated = await conditional(id, claimedVersion, { checkpoint: { steps } });
      return { skipped: false, task: updated };
    },

    async pauseForApproval(id, claimedVersion, approvalId) {
      return conditional(id, claimedVersion, { status: "waiting_approval", approvalId, leaseOwner: null, leaseExpiresAt: null });
    },

    async complete(id, claimedVersion, result) {
      return conditional(id, claimedVersion, { status: "succeeded", result, leaseOwner: null, leaseExpiresAt: null });
    },

    async fail(id, claimedVersion, error) {
      const cur = await store.getTask(id);
      if (!cur) throw new FencedError("task missing");
      const attempts = (cur.attempts || 0) + 1;
      const errText = typeof error === "string" ? error : (error && error.message) || "task failed";
      if (attempts >= cur.maxAttempts) {
        return conditional(id, claimedVersion, { status: "dead_letter", attempts, error: errText, leaseOwner: null, leaseExpiresAt: null });
      }
      return conditional(id, claimedVersion, {
        status: "queued", attempts, error: errText,
        scheduledAt: iso(nowMs() + backoffMs(attempts)),
        leaseOwner: null, leaseExpiresAt: null,
      });
    },

    async cancel(id) {
      for (let i = 0; i < 5; i++) {
        const cur = await store.getTask(id);
        if (!cur) return null;
        if (["succeeded", "failed", "cancelled", "dead_letter"].includes(cur.status)) return cur;
        const updated = await store.updateTaskIfVersion(id, cur.version, { status: "cancelled", leaseOwner: null, leaseExpiresAt: null, updatedAt: now() });
        if (updated) {
          await appendAudit(store, { actor: "user", action: "task.cancelled", taskId: id }, { now });
          return updated;
        }
      }
      throw new FencedError("cancel raced repeatedly");
    },

    async materializeSchedules() {
      const at = now();
      const due = await store.listDueSchedules(at);
      const created = [];
      for (const s of due) {
        const slot = s.nextSlotAt;
        const res = await this.enqueue({
          userId: s.userId, type: s.type, payload: s.payload || {},
          idempotencyKey: "sched:" + s.id + ":" + slot, scheduledAt: slot,
        });
        await store.markScheduleMaterialized(s.id, iso(Date.parse(slot) + (s.intervalMs || 86400000)));
        if (res.created) created.push(res.task);
      }
      return created;
    },
  };
}
