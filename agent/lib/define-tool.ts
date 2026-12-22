import { defineTool, type ToolContext, type ToolLabelDefinition } from "eve/tools";
import type { z } from "zod";
import { toolCtx, type ToolCtx } from "../../lib/agent/context.ts";
import { kaneoRefusal, refusedInKaneoReply } from "../../lib/kaneo/reply-guard.ts";
import { blockedInRehearsal, simulated } from "../../lib/rehearsal/guard.ts";
import { runWithSecrets } from "../../lib/secrets.ts";

export function defineManfrodTool<S extends z.ZodObject>(definition: {
  description: string;
  inputSchema: S;
  deferred?: boolean;
  keepSecretPlaceholders?: boolean;
  secretHost?: (input: z.infer<S>) => string | null;
  label?: ToolLabelDefinition<z.infer<S>, string>;
  execute: (input: z.infer<S>, ctx: ToolCtx, runtime: ToolContext) => Promise<string>;
}) {
  return defineTool({
    description: definition.description,
    inputSchema: definition.inputSchema,
    ...(definition.deferred ? { deferred: true } : {}),
    ...(definition.label ? { label: definition.label } : {}),
    execute: (input: z.infer<S>, ctx) => {
      const context = toolCtx(ctx);
      if (blockedInRehearsal(context.kind, ctx.toolName)) return Promise.resolve(simulated(ctx.toolName, input));
      if (refusedInKaneoReply(context.kind, ctx.toolName)) return Promise.resolve(kaneoRefusal(ctx.toolName));
      const use = {
        toolName: ctx.toolName,
        userId: context.userId,
        sessionKey: context.sessionKey,
        keepPlaceholders: definition.keepSecretPlaceholders,
        destinationHost: definition.secretHost?.(input) ?? null,
      };
      return runWithSecrets(use, input, (resolved) => definition.execute(resolved, context, ctx));
    },
  });
}
