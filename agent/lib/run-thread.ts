import type { ToolContext } from "eve/tools";
import { proactiveRun, runIdOf, type ProactiveRun, type ToolCtx } from "../../lib/agent/context.ts";
import { runThread } from "../../lib/proactive.ts";

export type ConversationThread =
  | { kind: "thread"; channelId: string; threadTs: string }
  | { kind: "pending"; channelId: string; runId: string; run: ProactiveRun }
  | { kind: "none"; error: string };

export const PENDING_THREAD_NOTE =
  "It is attached to this conversation: your reply opens its thread. If you end this run without replying, nothing is posted now and its own later run opens the thread once it has something to say.";

export async function conversationThread(ctx: ToolCtx, runtime: Pick<ToolContext, "session">): Promise<ConversationThread> {
  const channelId = ctx.msgCtx.channel;
  const current = ctx.msgCtx.threadTs ?? ctx.msgCtx.ts;
  if (channelId && current) return { kind: "thread", channelId, threadTs: current };
  const run = proactiveRun(runtime);
  if (!channelId || !run) return { kind: "none", error: "There is no Slack conversation here." };
  const runId = runIdOf(runtime);
  const opened = await runThread(runId);
  return opened ? { kind: "thread", channelId, threadTs: opened } : { kind: "pending", channelId, runId, run };
}
