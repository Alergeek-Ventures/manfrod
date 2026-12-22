import { z } from "zod";
import { readStatus } from "../../lib/av-sessions/client.ts";
import { stopWatches, watchSession } from "../../lib/av-sessions/index.ts";
import { WATCH_MODES } from "../../lib/av-sessions/pace.ts";
import { AV_CLOUD, getProviderForUser } from "../../lib/mcp/index.ts";
import { channelAudience } from "../../lib/memory/access.ts";
import { GOAL_DOC, limitFrom, MODE_DOC, watchPlace } from "../lib/av-sessions.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";

export default defineManfrodTool({
  keepSecretPlaceholders: true,
  description:
    "Follow an AV Cloud session in this conversation, or stop following it. Sessions you start or continue are followed automatically; use follow for one that is already running, e.g. when someone asks you to keep an eye on it, and stop when its goal is met or someone tells you to stop. While following, you are woken here when the session answers, fails or gets stuck. Following ends on its own after 2 hours (once) or 24 hours (until_done). Stopping never interrupts the session itself.",
  inputSchema: z.object({
    action: z.enum(["follow", "stop"]),
    session_id: z
      .string()
      .regex(/^ses_[A-Za-z0-9_-]+$/)
      .optional()
      .describe("AV Cloud session ID. Required for follow; without it, stop ends all following in this thread"),
    mode: z.enum(WATCH_MODES).optional().describe(`For follow, until_done by default. ${MODE_DOC}`),
    goal: z.string().max(2000).optional().describe(`Required for follow. ${GOAL_DOC}`),
  }),
  async execute({ action, session_id: sessionId, mode = "until_done", goal }, ctx, runtime) {
    const place = await watchPlace(ctx, runtime);
    if (!place) return "There is no Slack conversation here to follow a session in.";
    if (action === "stop") {
      const stopped = await stopWatches(ctx.userId, place, sessionId ?? null);
      return stopped.length > 0
        ? `No longer following ${stopped.map((watch) => watch.sessionId).join(", ")}. The session itself was not interrupted.`
        : "No session was being followed here.";
    }
    if (!sessionId || !goal) return "Give session_id and goal to follow a session.";
    const provider = await getProviderForUser(ctx.userId, AV_CLOUD);
    if (!provider) return "AV Cloud is not available here.";
    if (!provider.availability.includes(await channelAudience(place.channelId)))
      return "AV Cloud is turned off in this kind of channel, so its sessions can't be followed here.";
    const reading = await readStatus(ctx.userId, sessionId);
    if (!reading.ok) return `${sessionId} can't be read, so it is not followed: ${reading.text}`;
    const { status, title, idleAt } = reading.value;
    await watchSession({ ...place, userId: ctx.userId, sessionId, title, mode, goal, seenIdleAt: idleAt, limitAt: limitFrom(ctx) });
    const idle = status === "idle" ? " It is idle right now: you will be woken by its next answer, not the one it already gave." : "";
    return `Following ${sessionId} (${mode}), status ${status}.${idle}`;
  },
});
