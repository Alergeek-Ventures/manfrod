import { defineDynamic, defineInstructions } from "eve/instructions";
import { buildSystemPrompt, skillRunnerPrompt } from "../../lib/agent/system-prompt.ts";
import { isBackgroundKind, toolCtx } from "../../lib/agent/context.ts";
import { isKaneoReply } from "../../lib/kaneo/reply-guard.ts";
import { replyInstructions } from "../../lib/kaneo/reply.ts";

export default defineDynamic({
  events: {
    "turn.started": async (_event, ctx) => {
      const tool = toolCtx(ctx);
      if (isBackgroundKind(tool.kind)) {
        return defineInstructions({ content: await skillRunnerPrompt(tool.msgCtx.channel, tool.userId) });
      }
      const channel = tool.sessionKey ? null : tool.msgCtx.channel;
      const prompt = await buildSystemPrompt(tool.userId, tool.sessionKey, tool.readableLevels, channel, tool.recurringReminderId);
      return defineInstructions({ content: isKaneoReply(tool.kind) ? `${prompt}\n\n${replyInstructions()}` : prompt });
    },
  },
});
