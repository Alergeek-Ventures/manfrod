import { z } from "zod";
import { deleteJobRecord, describeRecord, findJob, upsertJobRecord } from "../../lib/tasks/job-records.ts";
import { privateNote } from "../../lib/tasks/job-privacy.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";
import { JOB_DATA, JOB_NAME, RECORD_KEY } from "../lib/job-records.ts";

export default defineManfrodTool({
  deferred: true,
  keepSecretPlaceholders: true,
  description:
    "Save the current state of one person or thing a recurring job tracks (e.g. someone's limit reset time, last reported usage, status), or remove it with delete. The records of a job are shown to you in full in each of its runs and in its thread, so keep all state here instead of in notes or in the job's instructions. They are private to the job's owner. Deleting a record can't be undone; its logged events stay.",
  inputSchema: z.object({
    reminder_name: JOB_NAME,
    record_key: RECORD_KEY.describe(
      "Stable key of the person or thing within the job, e.g. a Slack ID or 'victoria'; reuse the existing one",
    ),
    label: z.string().trim().max(200).optional().describe("Readable name, e.g. the person's full name"),
    status: z.string().trim().min(1).max(50).optional().describe("Short state, e.g. 'active', 'waiting', 'on_leave', 'done'"),
    data: JOB_DATA.optional().describe("Fields to save. They are merged into the saved ones: the rest stays, and null removes a field"),
    delete: z.boolean().optional().describe("Set to true to remove the record instead"),
  }),
  async execute(input, ctx) {
    const job = await findJob(ctx.userId, {
      name: input.reminder_name,
      reminderId: ctx.recurringReminderId,
      sessionKey: ctx.sessionKey,
    });
    if (!job.ok) return job.error;
    if (input.delete) {
      return (await deleteJobRecord(job.reminder.id, input.record_key))
        ? `Removed record '${input.record_key}' of '${job.reminder.name}'.${privateNote(ctx.msgCtx.channel)}`
        : `'${job.reminder.name}' has no record '${input.record_key}'.${privateNote(ctx.msgCtx.channel)}`;
    }
    const record = await upsertJobRecord(job.reminder.id, {
      recordKey: input.record_key,
      label: input.label,
      status: input.status,
      data: input.data,
    });
    return `Saved in '${job.reminder.name}':\n${describeRecord(record)}${privateNote(ctx.msgCtx.channel)}`;
  },
});
