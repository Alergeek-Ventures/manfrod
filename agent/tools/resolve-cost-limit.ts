import { z } from "zod";
import { COST_DECISIONS, resolveCostStop } from "../../lib/tasks/cost-limit-actions.ts";
import { pendingStopInThread, usd } from "../../lib/tasks/cost-limit-stops.ts";
import { MAX_COST_USD } from "../../lib/tasks/job-proposal-draft.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";
import { conversationThread } from "../lib/run-thread.ts";

export default defineManfrodTool({
  description:
    "Decide what happens after a recurring job or task run was stopped by its cost limit in this thread, as its owner asked in chat: 'raise' sets a new limit per run for good and finishes the stopped run, 'once' finishes only the stopped run with a higher limit, 'leave' keeps the limit and waits for the next run. Only the job's owner can decide.",
  inputSchema: z.object({
    decision: z.enum(COST_DECISIONS).describe("raise for good, finish once, or leave it"),
    max_cost_usd: z
      .number()
      .min(0.01)
      .max(MAX_COST_USD)
      .optional()
      .describe("The limit per run in US dollars the person named; omit to use 30% above the current one"),
  }),
  async execute(input, ctx, runtime) {
    if (ctx.kind !== "slack") return "Only the job's owner can decide this, in a live Slack conversation.";
    const thread = await conversationThread(ctx, runtime);
    if (thread.kind !== "thread") return "There is no Slack thread here.";
    const stop = await pendingStopInThread(ctx.userId, thread.channelId, thread.threadTs);
    if (!stop) return "There is no run stopped by its cost limit in this thread that belongs to the person you act for.";
    const result = await resolveCostStop(stop.id, ctx.userId, input.decision, input.max_cost_usd ?? null);
    if (!result.ok) return result.error;
    if (input.decision === "leave")
      return `Kept the limit of '${result.label}'; the next scheduled run picks up the work. Answer in a few words.`;
    return `${input.decision === "raise" ? `Set the limit of '${result.label}' to ${usd(result.amount!)} per run and started` : `Started`} the rest of the stopped run${input.decision === "once" ? ` with a one-time ${usd(result.amount!)} limit` : ""}; it replies in this thread. The notice above already says so, so answer in a few words.`;
  },
});
