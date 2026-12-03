import type { ToolContext } from "eve/tools";
import { proactiveRun, runIdOf, type ToolCtx } from "../../lib/agent/context.ts";
import { ensureRunThread } from "../../lib/proactive.ts";

export type ConversationThread = { ok: true; channelId: string; threadTs: string } | { ok: false; error: string };

export async function conversationThread(
  ctx: ToolCtx,
  runtime: Pick<ToolContext, "session">,
  fallbackTitle: string,
): Promise<ConversationThread> {
  const channelId = ctx.msgCtx.channel;
  const current = ctx.msgCtx.threadTs ?? ctx.msgCtx.ts;
  if (channelId && current) return { ok: true, channelId, threadTs: current };
  const run = proactiveRun(runtime);
  if (!channelId || !run) return { ok: false, error: "There is no Slack conversation here." };
  const opened = await ensureRunThread({ channel: channelId, runId: runIdOf(runtime), run, kind: ctx.kind, fallbackTitle });
  return opened.ok
    ? { ok: true, channelId, threadTs: opened.threadTs }
    : { ok: false, error: `Could not open a thread in the direct message: ${opened.error}.` };
}
