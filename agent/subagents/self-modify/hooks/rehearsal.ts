import { defineHook } from "eve/hooks";
import { toolCtx } from "../../../../lib/agent/context.ts";
import { isKaneoReply } from "../../../../lib/kaneo/reply-guard.ts";
import { isRehearsal } from "../../../../lib/rehearsal/guard.ts";

export default defineHook({
  events: {
    "turn.started"(_event, ctx) {
      const { kind } = toolCtx(ctx);
      if (isRehearsal(kind) || isKaneoReply(kind)) ctx.cancel();
    },
  },
});
