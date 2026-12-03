import { z } from "zod";
import { cancelJob, getJob } from "../../lib/jobs/index.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";

const CANCELLABLE = /^(reminder|followup)_/;

export default defineManfrodTool({
  description: "Cancel a pending reminder or follow-up check of the person you are talking to by its job ID (see list-reminders).",
  inputSchema: z.object({ id: z.number().int().describe("The job ID of the reminder to cancel") }),
  async execute({ id }, ctx) {
    const job = await getJob(id);
    const args = (job?.args ?? {}) as Record<string, string>;
    if (!job || job.kind !== "trigger" || args.user_id !== ctx.userId || !CANCELLABLE.test(args.trigger_id ?? ""))
      return `No reminder #${id} of this person to cancel.`;
    await cancelJob(id);
    return `Reminder #${id} cancelled.`;
  },
});
