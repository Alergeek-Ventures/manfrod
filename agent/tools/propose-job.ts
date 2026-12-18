import { z } from "zod";
import { SELF_REVIEW_KIND } from "../../lib/self-review/rules.ts";
import { DRAFT_LIMITS, foreignFields, MAX_COST_USD, PROPOSAL_KINDS, proposeJob } from "../../lib/tasks/job-proposals.ts";
import { privateNote } from "../../lib/tasks/job-privacy.ts";
import { MAX_CHECK_MINUTES, MAX_CHECKS, MIN_CHECK_MINUTES } from "../../lib/tasks/index.ts";
import { MAX_RUNS_PER_DAY } from "../../lib/memory/reminders.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";
import { conversationThread } from "../lib/run-thread.ts";
import { AT_DOC } from "../lib/reminders.ts";

const initialRecordSchema = z.object({
  record_key: z.string().trim().min(1).max(100),
  label: z.string().trim().max(200).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

const formatErrors = (errors: Record<string, string>) =>
  Object.entries(errors)
    .map(([field, message]) => `${field}: ${message}`)
    .join("; ");

export default defineManfrodTool({
  keepSecretPlaceholders: true,
  description:
    "Propose a new recurring job or long-running task by showing an interactive Slack card whose fields the person can edit in place, with Stwórz / Anuluj buttons (or updating the pending one in this thread). In a channel only the person who asked sees the card. Always use this in live Slack conversations before creating a recurring job or task: nothing runs until that person, and nobody else, confirms on the card or explicitly in chat. Keep simple one-off reminders on set-reminder instead.",
  inputSchema: z.object({
    kind: z
      .enum(PROPOSAL_KINDS)
      .describe("'recurring' for a calendar schedule with no end, 'task' for a multi-step goal that stops when done"),
    title: z.string().min(1).max(DRAFT_LIMITS.title).describe("Short human-readable title shown on the card"),
    goal: z.string().min(1).max(DRAFT_LIMITS.goal).describe("What this job or task achieves and for whom"),
    success_criteria: z
      .string()
      .min(1)
      .max(DRAFT_LIMITS.success_criteria)
      .describe("Concrete condition for a good run (recurring) or done (task)"),
    instructions: z
      .string()
      .min(1)
      .max(DRAFT_LIMITS.instructions)
      .describe("Step-by-step instructions naming the tools to use; for recurring jobs keep state in job records, not hardcoded here"),
    max_cost_usd: z
      .number()
      .min(0.01)
      .max(MAX_COST_USD)
      .optional()
      .describe(
        "Hard cost cap in US dollars for one run (one check of a task); the run is stopped once it spends this much. Defaults to 1",
      ),
    target_people: z
      .array(z.string().min(1).max(DRAFT_LIMITS.person))
      .max(DRAFT_LIMITS.people)
      .optional()
      .describe("People involved or contacted (names or Slack IDs)"),
    notify_channel: z
      .string()
      .min(1)
      .max(DRAFT_LIMITS.channel)
      .nullable()
      .optional()
      .describe("Optional channel name or ID where results are posted (owner must be a member)"),
    name: z.string().max(DRAFT_LIMITS.name).optional().describe("Recurring only: unique lowercase slug, e.g. 'weekly_usage_report'"),
    cron: z
      .string()
      .optional()
      .describe(`Recurring only: 5-field cron, at most ${MAX_RUNS_PER_DAY} runs/day and at least 1h apart, e.g. '0 9 * * 1'`),
    timezone: z.string().optional().describe("Recurring only: IANA timezone, defaults to Europe/Warsaw"),
    initial_records: z
      .array(initialRecordSchema)
      .max(DRAFT_LIMITS.initial_records)
      .optional()
      .describe("Recurring only: optional initial records seeded into recurring_job_records when confirmed"),
    check_every_minutes: z
      .number()
      .int()
      .min(MIN_CHECK_MINUTES)
      .max(MAX_CHECK_MINUTES)
      .optional()
      .describe("Task only: interval between checks on workdays 8-18 Warsaw time"),
    max_checks: z.number().int().min(1).max(MAX_CHECKS).nullable().optional().describe("Task only: optional cap on total checks"),
    first_check_at: z.string().nullable().optional().describe(`Task only: optional first check time. ${AT_DOC}`),
    deadline: z.string().nullable().optional().describe(`Task only: optional deadline in the future. ${AT_DOC}`),
    target_channel: z
      .string()
      .min(1)
      .max(DRAFT_LIMITS.channel)
      .nullable()
      .optional()
      .describe("Task only: optional channel name or ID of another thread to work in (requires target_thread_ts)"),
    target_thread_ts: z.string().nullable().optional().describe("Task only: thread_ts in target_channel"),
  }),
  async execute(input, ctx, runtime) {
    if (ctx.kind === SELF_REVIEW_KIND) return "Self-review can't propose jobs.";
    const thread = await conversationThread(ctx, runtime);
    if (thread.kind !== "thread") return "propose-job can only be used in an interactive Slack conversation thread.";
    const note = privateNote(thread.channelId);
    const { kind, ...draft } = input;
    const foreign = foreignFields(kind, draft);
    if (foreign.length > 0) return `Fields do not match kind '${kind}': ${foreign.join(", ")}.${note}`;
    const result = await proposeJob({
      ownerUserId: ctx.userId,
      channelId: thread.channelId,
      threadTs: thread.threadTs,
      kind,
      draft,
    });
    if (!result.ok) {
      return `Could not propose job: ${result.errors ? formatErrors(result.errors) : (result.error ?? "unknown error")}${note}`;
    }
    return `${result.replaced ? "Updated the pending proposal and showed its card" : "Showed the proposal card"} (${result.proposal.id}) in this thread. Do not repeat its fields; tell the person in one short sentence to review the card and edit the fields and click Stwórz or Anuluj, or reply here with changes.${note}`;
  },
});
