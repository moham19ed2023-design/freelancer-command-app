// Policy Engine (Phase-0 slice): risk classification defaults plus the
// allow / deny / needs_approval decision used before any tool execution
// (native or MCP). Approvals bind the exact payload hash; budgets are
// hard stops, never warnings.
import { stableStringify } from "./util.js";

const SENSITIVE_RE = /\b(send|delete|remove|pay|payment|charge|refund|export|archive|transfer|publish|approve|wipe|disable)\b/;
const READ_RE = /\b(list|get|read|summarize|summary|search|find|show|count|describe|fetch|lookup)\b/;

export function inferRiskClass(toolName, description = "") {
  const text = (String(toolName) + " " + String(description)).toLowerCase().replace(/_/g, " ");
  if (SENSITIVE_RE.test(text)) return "sensitive";
  if (READ_RE.test(text)) return "read";
  return "draft";
}

export function createPolicy({ hashFn, now = () => new Date().toISOString() }) {
  if (typeof hashFn !== "function") throw new Error("policy requires a hashFn adapter");
  return {
    async payloadHash(args) {
      return hashFn(stableStringify(args == null ? {} : args));
    },
    async evaluate({ toolName, riskClass, toolEnabled = true, args = {}, approval = null, spentMicros = 0, estimateMicros = 0, dailyCapMicros = null }) {
      const payloadHash = await hashFn(stableStringify(args || {}));
      if (toolEnabled === false) return { decision: "deny", reason: "tool_disabled", payloadHash };
      if (riskClass === "sensitive") {
        const expired = approval && approval.expiresAt && Date.parse(approval.expiresAt) <= Date.parse(now());
        const ok = approval && approval.status === "approved" && approval.payloadHash === payloadHash && !expired;
        if (!ok) {
          return {
            decision: "needs_approval",
            reason: approval ? (expired ? "approval_expired" : "approval_invalid_or_stale") : "approval_required",
            payloadHash,
          };
        }
      }
      if (dailyCapMicros != null && spentMicros + estimateMicros > dailyCapMicros) {
        return { decision: "deny", reason: "budget_exceeded", payloadHash };
      }
      return { decision: "allow", reason: "ok", payloadHash };
    },
  };
}
