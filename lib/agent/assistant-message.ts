import { broadcast } from "../events/index.ts";
import { EVENTS, sendEvent } from "../inngest/client.ts";
import { logger } from "../log.ts";
import { createMessage } from "../memory/messages.ts";
import type { ToolCtx } from "./context.ts";

const log = logger("Agent.Server");

export async function persistAssistantMessage(tool: ToolCtx, sessionKey: string, content: string): Promise<void> {
  if (!tool.userId) return;
  try {
    await createMessage(tool.userId, {
      role: "assistant",
      content,
      sessionKey,
      receivedAt: new Date(Math.floor(Date.now() / 1000) * 1000),
    });
  } catch (error) {
    log.error(`Agent.Server failed to persist assistant message for user ${tool.userId}: ${(error as Error).message}`);
  }
  await sendEvent(EVENTS.sessionActivity, { sessionKey, writeAccess: tool.writeAccess, slackChannelId: tool.msgCtx.channel });
}

export async function recordProactiveReply(tool: ToolCtx, sessionKey: string, content: string): Promise<void> {
  await persistAssistantMessage(tool, sessionKey, content);
  await broadcast("responding", { userId: tool.userId || null, sessionKey, source: "proactive", meta: { content } });
}
