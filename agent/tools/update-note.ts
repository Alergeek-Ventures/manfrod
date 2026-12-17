import { z } from "zod";
import { canModify, getNodeAccessible, isSoul, updateNodeAs } from "../../lib/memory/nodes.ts";
import { embedQuery } from "../../lib/voyage.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";

const FORBIDDEN = "Outside a team channel or DM you can only edit your own notes.";

export default defineManfrodTool({
  deferred: true,
  keepSecretPlaceholders: true,
  description:
    "Update the content of an existing note in place when someone corrects or updates a previously saved fact, instead of creating a conflicting duplicate. Works on any note visible here when in a DM or team channel; in client channels only on the person's own notes. Cannot edit soul notes (use update-soul instead).",
  inputSchema: z.object({
    id: z.string().describe("UUID of the note to update"),
    content: z.string().min(1).describe("The full updated note content (1-2 sentences)"),
  }),
  async execute({ id, content }, ctx) {
    const soulMessage = `Note ${id} is a soul and can't be edited with update-note. Change it with update-soul instead.`;
    if (await isSoul(id)) return soulMessage;
    const actor = { userId: ctx.userId, readableLevels: ctx.readableLevels };
    const node = await getNodeAccessible(ctx.readableLevels, id);
    if (!node) return `Note not found: ${id}`;
    if (!canModify(node, actor)) return FORBIDDEN;

    let embedding: number[];
    try {
      embedding = await embedQuery(content);
    } catch (error) {
      return `Failed to generate embedding: ${(error as Error).message}`;
    }

    const result = await updateNodeAs(actor, id, { content, embedding });
    if (result.ok) return `Updated note: ${result.node.id}`;
    if (result.error === "soul") return soulMessage;
    return result.error === "forbidden" ? FORBIDDEN : `Note not found: ${id}`;
  },
});
