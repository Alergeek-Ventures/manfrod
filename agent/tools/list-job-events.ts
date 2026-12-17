import { z } from "zod";
import { describeEvent, describeRecord, findJob, listJobEvents, listJobRecords, MAX_LISTED_EVENTS } from "../../lib/tasks/job-records.ts";
import { privateNote } from "../../lib/tasks/job-privacy.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";
import { JOB_NAME, RECORD_KEY } from "../lib/job-records.ts";

export default defineManfrodTool({
  deferred: true,
  description:
    "Read a recurring job's history: who was asked when, who replied, which numbers they reported, with exact counts per kind. Use it to answer questions about what the job did and to compute averages, instead of guessing from memory. With record_key it also shows that record's current state. It is private to the job's owner.",
  inputSchema: z.object({
    reminder_name: JOB_NAME,
    record_key: RECORD_KEY.optional().describe("Only events about this record"),
    since_days: z.number().int().min(1).max(3650).optional().describe("Only events from the last N days"),
    limit: z.number().int().min(1).max(MAX_LISTED_EVENTS).optional().describe("How many events to list, newest first (default 50)"),
  }),
  async execute(input, ctx) {
    const job = await findJob(ctx.userId, {
      name: input.reminder_name,
      reminderId: ctx.recurringReminderId,
      sessionKey: ctx.sessionKey,
    });
    if (!job.ok) return job.error;
    const [{ events, counts }, records] = await Promise.all([
      listJobEvents(job.reminder.id, { recordKey: input.record_key, sinceDays: input.since_days, limit: input.limit }),
      input.record_key ? listJobRecords(job.reminder.id) : [],
    ]);
    const record = records.find((candidate) => candidate.recordKey === input.record_key);
    const scope = `'${job.reminder.name}'${input.record_key ? `, ${input.record_key}` : ""}${input.since_days ? `, last ${input.since_days} day(s)` : ""}`;
    const state = record ? `Current record:\n${describeRecord(record)}\n\n` : "";
    if (events.length === 0) return `${state}No events for ${scope}.${privateNote(ctx.msgCtx.channel)}`;
    const total = counts.reduce((sum, row) => sum + row.total, 0);
    return `${state}Events for ${scope}: ${total} in total (${counts.map((row) => `${row.kind}: ${row.total}`).join(", ")}).
${events.length < total ? `The ${events.length} newest, newest first` : "Newest first"} (Warsaw time):
${events.map((event) => describeEvent(event)).join("\n")}${privateNote(ctx.msgCtx.channel)}`;
  },
});
