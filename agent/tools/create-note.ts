import { z } from "zod";
import { flaggable, isBackgroundKind, proactiveRun, type ToolCtx } from "../../lib/agent/context.ts";
import { logger } from "../../lib/log.ts";
import { privateLevel } from "../../lib/memory/access.ts";
import { safeErrorSummary } from "../../lib/memory/errors.ts";
import { createNode, ValidationError } from "../../lib/memory/nodes.ts";
import { flagMessage } from "../../lib/memory/pending.ts";
import { addUpdate } from "../../lib/tasks/index.ts";
import { embedQuery } from "../../lib/voyage.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";

const log = logger("Tools");

class NoWriteAccessError extends Error {
  override name = "NoWriteAccessError";
  constructor() {
    super("this run has no memory space to write to");
  }
}

function targetAccess(ctx: ToolCtx): string[] {
  if (ctx.writeAccess.length > 0) return ctx.writeAccess;
  if (ctx.userId && !isBackgroundKind(ctx.kind)) return [privateLevel(ctx.userId)];
  return [];
}

async function writeNote(ctx: ToolCtx, access: string[], content: string) {
  if (access.length === 0) throw new NoWriteAccessError();
  let embedding: number[] | null = null;
  let embeddingError: string | null = null;
  try {
    embedding = await embedQuery(content).catch(() => embedQuery(content));
  } catch (error) {
    embeddingError = safeErrorSummary(error);
    log.warn(
      `create-note: embedding failed, saving without one: kind=${ctx.kind} user=${ctx.userId} task=${ctx.taskId ?? "none"} contentLength=${content.length} error=${embeddingError}`,
    );
  }
  try {
    return { node: await createNode(ctx.userId, access, { content, embedding }), embeddingError };
  } catch (error) {
    if (error instanceof ValidationError) throw error;
    return { node: await createNode(ctx.userId, access, { content, embedding }), embeddingError };
  }
}

async function keepContent(taskId: string, content: string, failure: string): Promise<boolean> {
  try {
    await addUpdate(taskId, `Note not saved (${failure}): ${content}`);
    return true;
  } catch (error) {
    log.error(`create-note: could not keep the unsaved note as a progress note of task ${taskId}: ${safeErrorSummary(error)}`);
    return false;
  }
}

async function failed(ctx: ToolCtx, access: string[], content: string, key: string | null, error: unknown): Promise<string> {
  const reason = safeErrorSummary(error);
  const accessJson = JSON.stringify(access);
  log.error(
    `create-note failed: kind=${ctx.kind} user=${ctx.userId} channel=${ctx.msgCtx.channel ?? "none"} task=${ctx.taskId ?? "none"} proactiveKey=${key ?? "none"} access=${accessJson} contentLength=${content.length} error=${reason}`,
  );
  const where = `in ${accessJson} for user ${ctx.userId}${ctx.taskId ? `, task ${ctx.taskId}` : ""}${key ? `, run ${key}` : ""}`;
  const summary = `Failed to save the note ${where}: ${reason}. `;
  const instruction = "Include the unsaved content and the exact error above in your message to the person";
  if (ctx.taskId && (await keepContent(ctx.taskId, content, reason))) {
    return `${summary}The content is also kept as a progress note of task ${ctx.taskId}, but progress notes are not searchable once the task closes. ${instruction}.`;
  }
  return `${summary}The content was not saved anywhere. ${instruction}.`;
}

export default defineManfrodTool({
  keepSecretPlaceholders: true,
  description:
    "Flag content for the background memory to save as a note (the memory batch does the actual write, deduplicated with passive capture). Use for facts worth remembering. Save only what the person told you or asked you to remember: never copy another person's details or preferences into notes about the person you're talking to, and don't re-save the leftover content of a note you were asked to delete unless they asked for it. In a task check or a recurring job, facts the task collected for its owner (e.g. someone's reply to your send-dm) may be saved; they are saved into the memory space of the conversation the task or job runs in (the owner's private space when it runs in their DM), and only what the task needs.",
  inputSchema: z.object({ content: z.string().describe("The atomic idea or fact (1-2 sentences)") }),
  async execute({ content }, ctx, runtime) {
    const message = flaggable(ctx.msgCtx);
    if (message) {
      try {
        await flagMessage(message.channel, message.ts, "create_memory", { content });
        return "Queued for the background memory, which writes the note after it processes this message, usually within minutes. The note doesn't exist yet: say it will be saved, not that it is saved.";
      } catch (error) {
        log.error(
          `create-note: queueing failed for channel=${message.channel} ts=${message.ts} user=${ctx.userId} task=${ctx.taskId ?? "none"}, writing directly: ${safeErrorSummary(error)}`,
        );
      }
    }
    const access = targetAccess(ctx);
    try {
      const { node, embeddingError } = await writeNote(ctx, access, content);
      return embeddingError
        ? `Created note in slipbox: ${node.id}. It was saved without an embedding (${embeddingError}), so it is found by text search only.`
        : `Created note in slipbox: ${node.id}`;
    } catch (error) {
      return failed(ctx, access, content, proactiveRun(runtime)?.key ?? null, error);
    }
  },
});
