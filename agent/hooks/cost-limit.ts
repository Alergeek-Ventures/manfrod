import { defineHook } from "eve/hooks";
import { proactiveRun, toolCtx } from "../../lib/agent/context.ts";
import { logger } from "../../lib/log.ts";
import { isRehearsal } from "../../lib/rehearsal/guard.ts";
import { addCost, noteModel, recordCostStop, startCostTracking, stopCostTracking } from "../../lib/tasks/cost-limit.ts";

const log = logger("Agent.CostLimit");

export default defineHook({
  events: {
    async "turn.started"(_event, ctx) {
      const tool = toolCtx(ctx);
      if (isRehearsal(tool.kind)) return;
      const override = (ctx.session.auth.current ?? ctx.session.auth.initiator)?.attributes.costLimitUsd;
      await startCostTracking(
        ctx.session.id,
        { recurringReminderId: tool.recurringReminderId, taskId: tool.taskId },
        { channelId: tool.msgCtx.channel, threadTs: tool.msgCtx.threadTs, key: proactiveRun(ctx)?.key ?? null },
        typeof override === "string" ? override : null,
      ).catch((error) => log.error(`Agent.CostLimit: limit of ${ctx.session.id} not loaded: ${(error as Error).message}`));
    },

    "step.started"(event, ctx) {
      noteModel(ctx.session.id, event.data.modelId);
    },

    "step.completed"(event, ctx) {
      const usage = event.data.usage ?? {};
      const stopped = addCost(ctx.session.id, {
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        cached_tokens: usage.cacheReadTokens,
        cache_creation_tokens: usage.cacheWriteTokens,
        costUsd: usage.costUsd,
      });
      if (!stopped) return;
      ctx.cancel();
      void recordCostStop(stopped).catch((error) => log.error(`Agent.CostLimit: stop not recorded: ${(error as Error).message}`));
    },

    "turn.completed"(_event, ctx) {
      stopCostTracking(ctx.session.id);
    },
    "turn.failed"(_event, ctx) {
      stopCostTracking(ctx.session.id);
    },
    "turn.cancelled"(_event, ctx) {
      stopCostTracking(ctx.session.id);
    },
  },
});
