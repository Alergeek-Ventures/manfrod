import type { ToolContext } from "eve/tools";
import type { ToolCtx } from "../../lib/agent/context.ts";
import { readStatus, sessionIdIn } from "../../lib/av-sessions/client.ts";
import { watchSession, type WatchPlace } from "../../lib/av-sessions/index.ts";
import { WATCH_MODES, type WatchMode } from "../../lib/av-sessions/pace.ts";
import { logger } from "../../lib/log.ts";
import { AV_CLOUD } from "../../lib/mcp/index.ts";
import { callUserMcp } from "../../lib/mcp/tools.ts";
import { conversationThread } from "./run-thread.ts";

const log = logger("AvSessions");
const START = "coordinator_session_start";
const CONTINUE = "coordinator_session_continue";
const GOAL_CHARS = 2_000;

export const MODE_DOC =
  "once: a single question or check, over with the session's first answer. until_done: longer work (implementing, taking a pull request to the end, watching something overnight), where the session may answer several times before the goal is met.";
export const GOAL_DOC = "What the person wants from the session and when it counts as done, for your future self";

const WATCH_FIELDS = {
  watch: {
    type: "string",
    enum: [...WATCH_MODES, "none"],
    description: `How to follow the session. ${MODE_DOC} none: nobody needs the result here.`,
  },
  watch_goal: { type: "string", description: GOAL_DOC },
};
const WATCH_NOTE =
  "You are woken in this conversation when the session answers, fails or gets stuck, so say you'll come back with the result and don't schedule a follow-up check or poll its status.";

export const startsWork = (providerId: string, remoteName: string) =>
  providerId === AV_CLOUD && (remoteName === START || remoteName === CONTINUE);

export function withWatchFields(description: string, schema: Record<string, any>) {
  return {
    description: `${description} ${WATCH_NOTE}`,
    inputSchema: {
      ...schema,
      properties: { ...schema.properties, ...WATCH_FIELDS },
      required: [...(schema.required ?? []), "watch", "watch_goal"],
    },
  };
}

export function withoutWatchFields(input: unknown): Record<string, unknown> {
  const { watch: _watch, watch_goal: _goal, ...rest } = (input ?? {}) as Record<string, unknown>;
  return rest;
}

export async function watchPlace(ctx: ToolCtx, runtime: Pick<ToolContext, "session">): Promise<WatchPlace | null> {
  const thread = await conversationThread(ctx, runtime);
  if (thread.kind === "none") return null;
  return thread.kind === "thread"
    ? { channelId: thread.channelId, threadTs: thread.threadTs, runId: null }
    : { channelId: thread.channelId, threadTs: null, runId: thread.runId };
}

export const limitFrom = (ctx: ToolCtx) => (ctx.avSessionLimit ? new Date(ctx.avSessionLimit) : null);

const isMode = (value: unknown): value is WatchMode => (WATCH_MODES as readonly unknown[]).includes(value);

export async function startWork(
  remoteName: string,
  requested: unknown,
  args: Record<string, unknown>,
  ctx: ToolCtx,
  runtime: Pick<ToolContext, "session">,
): Promise<string> {
  const { watch, watch_goal: goal, prompt } = (requested ?? {}) as Record<string, unknown>;
  const knownId = remoteName === CONTINUE && typeof args.session_id === "string" ? args.session_id : null;
  const askedAt = Date.now();
  const before = knownId && watch !== "none" ? await readStatus(ctx.userId, knownId) : null;
  const result = await callUserMcp(ctx.userId, AV_CLOUD, remoteName, args);
  if (!result.ok || watch === "none") return result.text;
  const sessionId = knownId ?? sessionIdIn(result.text);
  const unwatched = `${result.text}\n\nThis session is NOT followed automatically: check it yourself with schedule-followup-check.`;
  if (!sessionId) return unwatched;
  try {
    const place = await watchPlace(ctx, runtime);
    if (!place) return unwatched;
    const title = before?.ok ? before.value.title : typeof args.title === "string" ? args.title : null;
    const mode = isMode(watch) ? watch : "once";
    await watchSession({
      ...place,
      userId: ctx.userId,
      sessionId,
      title,
      mode,
      goal: (typeof goal === "string" && goal.trim() !== "" ? goal : String(prompt ?? "")).slice(0, GOAL_CHARS),
      seenIdleAt: before ? (before.ok ? before.value.idleAt : askedAt) : 0,
      limitAt: limitFrom(ctx),
    });
    return `${result.text}\n\nFollowing ${sessionId} (${mode}). ${WATCH_NOTE}`;
  } catch (error) {
    log.error(`AvSessions: could not follow ${sessionId}: ${(error as Error).message}`);
    return unwatched;
  }
}
