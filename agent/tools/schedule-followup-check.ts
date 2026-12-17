import type { ToolContext } from "eve/tools";
import { z } from "zod";
import type { ToolCtx } from "../../lib/agent/context.ts";
import { enqueue } from "../../lib/jobs/index.ts";
import { AT_DOC, displayDate, dmThread, parseAt, shortHash } from "../lib/reminders.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";
import { conversationThread, PENDING_THREAD_NOTE } from "../lib/run-thread.ts";
import { addPendingBinding } from "../../lib/proactive-bindings.ts";
import { WORKING_HOURS, withinWorkingHours } from "../../lib/time.ts";

async function followupThread(
  ctx: ToolCtx,
  runtime: Pick<ToolContext, "session">,
): Promise<{ args: Record<string, string>; pendingRun: string | null }> {
  const current = dmThread(ctx.msgCtx);
  if (current.dm_thread_ts || !ctx.msgCtx.channel?.startsWith("D")) return { args: current, pendingRun: null };
  const thread = await conversationThread(ctx, runtime);
  if (thread.kind === "thread") return { args: { dm_channel_id: thread.channelId, dm_thread_ts: thread.threadTs }, pendingRun: null };
  if (thread.kind === "pending") return { args: { dm_channel_id: thread.channelId }, pendingRun: thread.runId };
  return { args: {}, pendingRun: null };
}

export default defineManfrodTool({
  keepSecretPlaceholders: true,
  description:
    "Schedule a follow-up check for YOURSELF at a specific time — for when you (not the user) need to re-verify something later, e.g. checking back after being told 'still working' or 'not done yet'. Unlike set-reminder, this isn't a user-facing reminder: `instructions` is what you should actually do when it fires (call tools, decide whether there's anything worth saying), written as if telling your future self what to do — not as a message to relay verbatim. Scheduled from a DM, it continues in the same DM thread.",
  inputSchema: z.object({
    instructions: z.string().describe("Full instructions for that future turn — what to check and how to react"),
    at: z.string().describe(AT_DOC),
    working_hours: z
      .boolean()
      .optional()
      .describe(
        `Set when the follow-up will message people: a time before ${WORKING_HOURS.start}:00 moves to ${WORKING_HOURS.start}:00 that day and a time from ${WORKING_HOURS.end}:00 on moves to ${WORKING_HOURS.start}:00 the next day (Warsaw time)`,
      ),
  }),
  async execute({ instructions, at, working_hours }, ctx, runtime) {
    const requested = parseAt(at);
    if (!requested) return "Invalid datetime. Use ISO8601 UTC like '2026-02-04T14:00:00Z'";
    const scheduledAt = working_hours ? withinWorkingHours(requested) : requested;
    if (scheduledAt <= new Date()) return "Cannot schedule a follow-up in the past. Provide a future datetime.";
    const thread = await followupThread(ctx, runtime);
    const { job } = await enqueue(
      "trigger",
      {
        prompt: instructions,
        trigger_id: `followup_${shortHash(`${instructions}|${scheduledAt.toISOString()}`)}`,
        user_id: ctx.userId,
        ...thread.args,
        ...(ctx.recurringReminderId ? { job_reminder_id: ctx.recurringReminderId } : {}),
      },
      { scheduledAt },
    );
    if (thread.pendingRun) await addPendingBinding(thread.pendingRun, { jobId: job!.id });
    const moved = scheduledAt.getTime() !== requested.getTime() ? ` (moved into working hours from ${displayDate(requested)})` : "";
    return `Follow-up check scheduled (job #${job!.id}) for ${displayDate(scheduledAt)}${moved}.${thread.pendingRun ? ` ${PENDING_THREAD_NOTE}` : ""}`;
  },
});
