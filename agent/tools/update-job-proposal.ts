import { z } from "zod";
import { SELF_REVIEW_KIND } from "../../lib/self-review/rules.ts";
import {
  cancelJobProposal,
  confirmJobProposal,
  DRAFT_LIMITS,
  ownPendingProposal,
  updateJobProposal,
  type DraftChanges,
} from "../../lib/tasks/job-proposals.ts";
import { MAX_CHECK_MINUTES, MAX_CHECKS, MIN_CHECK_MINUTES } from "../../lib/tasks/index.ts";
import { formatLocal } from "../../lib/time.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";
import { conversationThread } from "../lib/run-thread.ts";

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
    "Update, confirm, or cancel the pending job proposal of the person you act for in this thread (refreshing the existing Slack card in place). Use action 'update' when the user asks for changes in chat, 'confirm' only when they explicitly approve creating it, or 'cancel' when they want to drop it. Acting on someone else's proposal needs its proposal_id and works only for an admin; pass it only when they clearly name that proposal.",
  inputSchema: z.object({
    action: z.enum(["update", "confirm", "cancel"]).describe("What to do with the pending proposal"),
    proposal_id: z
      .string()
      .optional()
      .describe("Proposal UUID, required for someone else's proposal; defaults to the person's own pending proposal in this thread"),
    title: z.string().min(1).max(DRAFT_LIMITS.title).optional(),
    goal: z.string().min(1).max(DRAFT_LIMITS.goal).optional(),
    success_criteria: z.string().min(1).max(DRAFT_LIMITS.success_criteria).optional(),
    instructions: z.string().min(1).max(DRAFT_LIMITS.instructions).optional(),
    budget_summary: z.string().min(1).max(DRAFT_LIMITS.budget_summary).optional(),
    target_people: z.array(z.string().min(1).max(DRAFT_LIMITS.person)).max(DRAFT_LIMITS.people).optional(),
    notify_channel: z.string().min(1).max(DRAFT_LIMITS.channel).nullable().optional(),
    name: z.string().max(DRAFT_LIMITS.name).optional(),
    cron: z.string().optional(),
    timezone: z.string().optional(),
    initial_records: z.array(initialRecordSchema).max(DRAFT_LIMITS.initial_records).optional(),
    check_every_minutes: z.number().int().min(MIN_CHECK_MINUTES).max(MAX_CHECK_MINUTES).optional(),
    max_checks: z.number().int().min(1).max(MAX_CHECKS).nullable().optional(),
    first_check_at: z.string().nullable().optional(),
    deadline: z.string().nullable().optional(),
    target_channel: z.string().min(1).max(DRAFT_LIMITS.channel).nullable().optional(),
    target_thread_ts: z.string().nullable().optional(),
  }),
  async execute(input, ctx, runtime) {
    if (ctx.kind === SELF_REVIEW_KIND) return "Self-review can't modify job proposals.";
    if (input.action === "confirm" && ctx.kind !== "slack") {
      return "A proposal can be confirmed only by a person in a live Slack conversation, in chat or with the card's button.";
    }
    let proposalId = input.proposal_id?.trim();
    if (!proposalId) {
      const thread = await conversationThread(ctx, runtime);
      if (thread.kind !== "thread") return "There is no Slack thread here; pass proposal_id.";
      const pending = await ownPendingProposal(ctx.userId, thread.channelId, thread.threadTs);
      if (!pending)
        return "The person you act for has no pending job proposal of their own in this thread. To act on someone else's, an admin has to name it and you pass its proposal_id.";
      proposalId = pending.id;
    }

    if (input.action === "cancel") {
      const result = await cancelJobProposal(proposalId, ctx.userId);
      if (!result.ok) return result.error;
      return `Cancelled job proposal ${proposalId} and updated its card.`;
    }

    if (input.action === "confirm") {
      const result = await confirmJobProposal(proposalId, ctx.userId);
      if (!result.ok) return result.error;
      const first = result.firstRunAt ? `, first run ${formatLocal(result.firstRunAt)} (Warsaw time)` : "";
      return `Confirmed proposal ${proposalId} and created ${result.proposal.kind} ${result.entityId}${first}. Card updated.`;
    }

    const { action: _action, proposal_id: _proposalId, ...changes } = input;
    const defined = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)) as DraftChanges;
    if (Object.keys(defined).length === 0) return "No fields were provided to update.";
    const result = await updateJobProposal(proposalId, ctx.userId, defined);
    if (!result.ok) {
      return `Could not update proposal: ${result.errors ? formatErrors(result.errors) : (result.error ?? "unknown error")}`;
    }
    return `Updated proposal ${proposalId} and refreshed its card in this thread.`;
  },
});
