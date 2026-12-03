import { sql } from "drizzle-orm";
import { z } from "zod";
import { listPendingJobs } from "../../lib/jobs/index.ts";
import { jobs, displayDate } from "../lib/reminders.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";

export default defineManfrodTool({
  description:
    "List the pending reminders and follow-up checks scheduled for the person you are talking to. Check it before scheduling another one for the same matter.",
  inputSchema: z.object({}),
  async execute(_args, ctx) {
    const pending = await listPendingJobs(
      "trigger",
      sql`(${jobs.args}->>'trigger_id' LIKE 'reminder_%' OR ${jobs.args}->>'trigger_id' LIKE 'followup_%') AND ${jobs.args}->>'user_id' = ${ctx.userId}`,
    );
    if (pending.length === 0) return "No pending reminders or follow-up checks.";
    const lines = pending.map((job) => {
      const args = job.args as Record<string, string>;
      return args.trigger_id.startsWith("followup_")
        ? `• #${job.id} at ${displayDate(job.scheduledAt)} (your follow-up check): ${clip(args.prompt)}`
        : `• #${job.id} at ${displayDate(job.scheduledAt)}: ${args.message}`;
    });
    return `Pending reminders and follow-up checks:\n${lines.join("\n")}`;
  },
});

const clip = (text: string) => (text.length > 300 ? `${text.slice(0, 300)}…` : text);
