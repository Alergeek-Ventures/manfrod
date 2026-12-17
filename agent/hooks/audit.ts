import { randomBytes } from "node:crypto";
import { defineHook } from "eve/hooks";
import { persistAssistantMessage } from "../../lib/agent/assistant-message.ts";
import { clearActiveAuthor, endTurn, setActiveAuthor, startTurn, turnFor } from "../../lib/agent/turns.ts";
import { broadcast, emit } from "../../lib/events/index.ts";
import { cost } from "../../lib/pricing.ts";
import { logger } from "../../lib/log.ts";
import { proactiveRun, toolCtx, type ToolCtx } from "../../lib/agent/context.ts";
import { hasPrivateJobData } from "../../lib/tasks/job-privacy.ts";
import { isRehearsal } from "../../lib/rehearsal/guard.ts";

const log = logger("Agent.Server");
const actionIds = new Map<string, string>();

function eventCtx(tool: ToolCtx) {
  return {
    userId: tool.userId || null,
    sessionKey: tool.sessionKey,
    source: tool.kind === "slack" ? "slack" : "proactive",
  };
}

function baseMeta(tool: ToolCtx) {
  return { write_access: tool.writeAccess, slack_channel_id: tool.msgCtx.channel };
}

const truncate = (text: string) => (text.length > 500 ? `${text.slice(0, 497)}...` : text);

function outputText(output: unknown): string {
  if (typeof output === "string") return output;
  return JSON.stringify(output) ?? "";
}

export default defineHook({
  events: {
    "turn.started"(_event, ctx) {
      if (isRehearsal(toolCtx(ctx).kind)) return;
      const tool = toolCtx(ctx);
      startTurn(ctx.session.id, tool.userId);
      if (tool.sessionKey) setActiveAuthor(tool.sessionKey, tool.userId, proactiveRun(ctx) !== null);
      emit("thinking", { ...eventCtx(tool), meta: baseMeta(tool) });
    },

    "step.started"(event, ctx) {
      if (isRehearsal(toolCtx(ctx).kind)) return;
      const tool = toolCtx(ctx);
      const turn = turnFor(ctx.session.id) ?? startTurn(ctx.session.id, tool.userId);
      turn.stepStartedAt = Date.now();
      turn.modelId = event.data.modelId.replace(/^openrouter\//, "");
      emit("llm_call_started", {
        ...eventCtx(tool),
        source: "llm",
        meta: { model: turn.modelId, provider: "openrouter", tier: "paid", purpose: "agent", attempt: 1 },
      });
    },

    "step.completed"(event, ctx) {
      if (isRehearsal(toolCtx(ctx).kind)) return;
      const tool = toolCtx(ctx);
      const turn = turnFor(ctx.session.id);
      const model = turn?.modelId ?? "unknown";
      const usage = event.data.usage ?? {};
      const tokens = {
        input_tokens: usage.inputTokens ?? 0,
        output_tokens: usage.outputTokens ?? 0,
        cached_tokens: usage.cacheReadTokens ?? 0,
        cache_creation_tokens: usage.cacheWriteTokens ?? 0,
      };
      emit("llm_call_succeeded", {
        ...eventCtx(tool),
        source: "llm",
        meta: {
          model,
          provider: "openrouter",
          tier: "paid",
          purpose: "agent",
          latency_ms: turn ? Date.now() - turn.stepStartedAt : null,
          total_tokens: tokens.input_tokens + tokens.output_tokens,
          cost_usd: usage.costUsd ?? cost(model, tokens),
          ...tokens,
        },
      });
    },

    "step.failed"(event, ctx) {
      if (isRehearsal(toolCtx(ctx).kind)) return;
      const tool = toolCtx(ctx);
      emit("llm_call_failed", {
        ...eventCtx(tool),
        source: "llm",
        meta: {
          model: turnFor(ctx.session.id)?.modelId ?? "unknown",
          provider: "openrouter",
          tier: "paid",
          purpose: "agent",
          error: event.data.message,
        },
      });
    },

    "actions.requested"(event, ctx) {
      if (isRehearsal(toolCtx(ctx).kind)) return;
      const tool = toolCtx(ctx);
      const turn = turnFor(ctx.session.id);
      log.info(`Agent.Server executing ${event.data.actions.length} tool(s) for user ${tool.userId}`);
      for (const action of event.data.actions) {
        const actionId = randomBytes(8).toString("hex");
        actionIds.set(action.callId, actionId);
        turn?.actionStartedAt.set(action.callId, Date.now());
        const name = "toolName" in action ? action.toolName : action.kind;
        const input = "input" in action && !hasPrivateJobData(name) ? action.input : {};
        emit("action_started", {
          ...eventCtx(tool),
          meta: { action_id: actionId, action: name, args: JSON.stringify(input) },
        });
      }
    },

    "action.result"(event, ctx) {
      if (isRehearsal(toolCtx(ctx).kind)) return;
      const tool = toolCtx(ctx);
      const result = event.data.result;
      const callId = result.callId;
      const startedAt = turnFor(ctx.session.id)?.actionStartedAt.get(callId);
      const isError = "isError" in result ? result.isError === true : false;
      const name = "toolName" in result ? result.toolName : result.kind;
      const output = hasPrivateJobData(name) ? "[private]" : "output" in result ? result.output : "";
      emit("action_completed", {
        ...eventCtx(tool),
        meta: {
          action_id: actionIds.get(callId) ?? callId,
          action: name,
          result: truncate(outputText(output)),
          duration_ms: startedAt ? Date.now() - startedAt : null,
          success: !isError,
        },
      });
      actionIds.delete(callId);
    },

    async "message.completed"(event, ctx) {
      if (isRehearsal(toolCtx(ctx).kind)) return;
      const tool = toolCtx(ctx);
      const text = event.data.message ?? "";
      if (event.data.finishReason === "tool-calls") {
        if (text.trim() !== "") emit("narrating", { ...eventCtx(tool), meta: { text } });
        return;
      }
      if (proactiveRun(ctx)) return;
      const content = text.trim() === "" ? "👍" : text;
      if (tool.sessionKey) await persistAssistantMessage(tool, tool.sessionKey, content);
      await broadcast("responding", { ...eventCtx(tool), meta: { content } });
      log.info(`Agent.Server broadcast response for user ${tool.userId} (${tool.kind})`);
    },

    "turn.completed"(_event, ctx) {
      if (isRehearsal(toolCtx(ctx).kind)) return;
      finish(ctx);
    },
    "turn.failed"(_event, ctx) {
      if (isRehearsal(toolCtx(ctx).kind)) return;
      finish(ctx);
    },
    "turn.cancelled"(_event, ctx) {
      if (isRehearsal(toolCtx(ctx).kind)) return;
      finish(ctx);
    },
  },
});

function finish(ctx: Parameters<typeof toolCtx>[0] & { session: { id: string } }) {
  const tool = toolCtx(ctx);
  endTurn(ctx.session.id);
  if (tool.sessionKey) clearActiveAuthor(tool.sessionKey);
}
