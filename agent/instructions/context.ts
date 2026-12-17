import { defineDynamic, defineInstructions } from "eve/instructions";
import { buildSystemPrompt, skillRunnerPrompt } from "../../lib/agent/system-prompt.ts";
import { isBackgroundKind, toolCtx } from "../../lib/agent/context.ts";

export default defineDynamic({
  events: {
    "turn.started": async (_event, ctx) => {
      const tool = toolCtx(ctx);
      if (isBackgroundKind(tool.kind)) {
        return defineInstructions({ content: await skillRunnerPrompt(tool.msgCtx.channel, tool.userId) });
      }
      const channel = tool.sessionKey ? null : tool.msgCtx.channel;
      return defineInstructions({
        content: await buildSystemPrompt(tool.userId, tool.sessionKey, tool.readableLevels, channel, tool.recurringReminderId),
      });
    },
  },
});
