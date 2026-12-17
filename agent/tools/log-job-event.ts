import { z } from "zod";
import { findJob, logJobEvent } from "../../lib/tasks/job-records.ts";
import { privateNote } from "../../lib/tasks/job-privacy.ts";
import { formatLocal } from "../../lib/time.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";
import { JOB_DATA, JOB_NAME, RECORD_KEY } from "../lib/job-records.ts";

export default defineManfrodTool({
  deferred: true,
  keepSecretPlaceholders: true,
  description:
    "Add one entry to a recurring job's history: that you asked someone, got a reply, skipped a person on leave, got a reported number. Log it right after it happened; entries are timestamped and can't be changed later. This history is what answers questions like 'how many times did you ask Victoria' and what averages are counted from. It is private to the job's owner. The current state itself goes to upsert-job-record.",
  inputSchema: z.object({
    reminder_name: JOB_NAME,
    record_key: RECORD_KEY.optional().describe("Key of the record it is about, the same as in upsert-job-record; omit for the whole job"),
    kind: z
      .string()
      .trim()
      .regex(/^[a-z][a-z0-9_]{0,49}$/)
      .describe("What happened, in snake_case: 'asked', 'replied', 'no_reply', 'skipped_leave', 'reported_usage', 'manual_note'"),
    summary: z.string().trim().min(1).max(500).describe("One sentence about it"),
    data: JOB_DATA.optional().describe("Exact values worth counting later, e.g. { usage_pct: 62 }"),
  }),
  async execute(input, ctx) {
    const job = await findJob(ctx.userId, {
      name: input.reminder_name,
      reminderId: ctx.recurringReminderId,
      sessionKey: ctx.sessionKey,
    });
    if (!job.ok) return job.error;
    const event = await logJobEvent(job.reminder.id, {
      recordKey: input.record_key,
      kind: input.kind,
      summary: input.summary,
      data: input.data,
    });
    return `Logged '${event.kind}'${event.recordKey ? ` for ${event.recordKey}` : ""} in '${job.reminder.name}' at ${formatLocal(event.insertedAt)}.${privateNote(ctx.msgCtx.channel)}`;
  },
});
