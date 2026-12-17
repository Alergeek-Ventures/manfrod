import { z } from "zod";
import { flaggable } from "../../lib/agent/context.ts";
import { createNode } from "../../lib/memory/nodes.ts";
import { flagMessage } from "../../lib/memory/pending.ts";
import { embedQuery } from "../../lib/voyage.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";

export default defineManfrodTool({
  keepSecretPlaceholders: true,
  description:
    "Flag content for the background memory to save as a note (the memory batch does the actual write, deduplicated with passive capture). Use for facts worth remembering. Save only what the person told you or asked you to remember: never copy another person's details or preferences into notes about the person you're talking to, and don't re-save the leftover content of a note you were asked to delete unless they asked for it. In an internal teammate's DM, pass visibility: 'internal' when saving a team-relevant work fact (e.g. a reply to a team request) so it isn't buried in private/<user>; never use it for personal/private matters or outside internal channels/DMs.",
  inputSchema: z.object({
    content: z.string().describe("The atomic idea or fact (1-2 sentences)"),
    visibility: z
      .enum(["default", "internal"])
      .optional()
      .describe(
        "Use 'internal' only in an internal teammate's DM for team-relevant work facts so colleagues can see them; refused outside internal channels/DMs.",
      ),
  }),
  async execute({ content, visibility }, ctx) {
    if (visibility === "internal" && !ctx.readableLevels.includes("internal")) {
      return "Refused: visibility 'internal' is only allowed in team channels and internal DMs.";
    }
    const writeAccess = visibility === "internal" ? ["internal"] : ctx.writeAccess;
    const message = flaggable(ctx.msgCtx);
    if (message) {
      await flagMessage(message.channel, message.ts, "create_memory", {
        content,
        ...(visibility === "internal" ? { write_access: ["internal"] } : {}),
      });
      return "Queued for the background memory, which writes the note after it processes this message, usually within minutes. The note doesn't exist yet: say it will be saved, not that it is saved.";
    }
    let embedding: number[];
    try {
      embedding = await embedQuery(content);
    } catch (error) {
      return `Failed to generate embedding: ${(error as Error).message}`;
    }
    try {
      const node = await createNode(ctx.userId, writeAccess, { content, embedding });
      return `Created note in slipbox: ${node.id}`;
    } catch (error) {
      return `Failed to create note: ${(error as Error).message}`;
    }
  },
});
