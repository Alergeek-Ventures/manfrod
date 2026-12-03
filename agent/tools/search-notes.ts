import { z } from "zod";
import { getNodeLinksAccessible } from "../../lib/memory/nodes.ts";
import { recordMemoryContext, search } from "../../lib/memory/search.ts";
import { PROJECT_DOC, noteDate, unknownProject, resolveProject } from "../lib/notes.ts";
import { isRehearsal } from "../../lib/rehearsal/guard.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";

export default defineManfrodTool({
  description:
    "Search your zettelkasten for relevant notes. Use this when you need to find facts, preferences, or context not in the initial note context. Each note shows the date it was written; when notes disagree, the newer one is the correction.",
  inputSchema: z.object({
    query: z.string().describe("Search query - what you want to find"),
    project: z.string().optional().describe(PROJECT_DOC),
  }),
  label: { start: ({ query }) => `Search notes for "${query}"` },
  async execute({ query, project }, ctx) {
    const resolved = await resolveProject(project, ctx.msgCtx);
    if (!resolved.ok) return unknownProject(project);
    const found = await search(ctx.userId, ctx.readableLevels, query, {
      limit: 10,
      projectId: resolved.id,
      sessionKey: ctx.sessionKey,
      purpose: "tool",
      audit: !isRehearsal(ctx.kind),
    });
    if (found.length === 0) return `No relevant notes found for: ${query}`;
    recordMemoryContext({
      userId: ctx.userId,
      sessionKey: ctx.sessionKey,
      readableLevels: ctx.readableLevels,
      noteIds: found.map((node) => node.id),
      kind: "tool",
    });
    const lines = await Promise.all(
      found.map(async (node) => {
        const linked = (await getNodeLinksAccessible(ctx.readableLevels, node.id)).map((other) => other.id).join(", ");
        const line = `- ${noteDate(node)} [${node.id}] ${node.content}`;
        return linked === "" ? line : `${line}\n  Linked to: ${linked}`;
      }),
    );
    return `Found ${found.length} notes:\n${lines.join("\n")}`;
  },
});
