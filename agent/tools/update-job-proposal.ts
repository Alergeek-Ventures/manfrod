import { z } from "zod";
import { SELF_REVIEW_KIND } from "../../lib/self-review/rules.ts";
import {
  cancelJobProposal,
  confirmJobProposal,
  DRAFT_LIMITS,
  MAX_COST_USD,
  ownPendingProposal,
  ownProposal,
  showCard,
  updateJobProposal,
  type DraftChanges,
} from "../../lib/tasks/job-proposals.ts";
import { privateNote } from "../../lib/tasks/job-privacy.ts";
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
    "Update, confirm, cancel or show again the pending job proposal of the person you act for in this thread. Only that person can see or change it. Use action 'update' when they ask for changes in chat, 'confirm' only when they explicitly approve creating it, 'cancel' when they want to drop it, 'show' when they can't see the card any more. Confirming posts a confirmation everyone in the thread sees.",
  inputSchema: z.object({
    action: z.enum(["update", "confirm", "cancel", "show"]).describe("What to do with the pending proposal"),
    proposal_id: z.string().optional().describe("Proposal UUID; defaults to the person's pending proposal in this thread"),
    title: z.string().min(1).max(DRAFT_LIMITS.title).optional(),
    goal: z.string().min(1).max(DRAFT_LIMITS.goal).optional(),
    success_criteria: z.string().min(1).max(DRAFT_LIMITS.success_criteria).optional(),
    instructions: z.string().min(1).max(DRAFT_LIMITS.instructions).optional(),
    max_cost_usd: z.number().min(0.01).max(MAX_COST_USD).optional(),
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
    const note = privateNote(ctx.msgCtx.channel);
    let proposalId = input.proposal_id?.trim();
    if (!proposalId) {
      const thread = await conversationThread(ctx, runtime);
      if (thread.kind !== "thread") return "There is no Slack thread here; pass proposal_id.";
      const pending = await ownPendingProposal(ctx.userId, thread.channelId, thread.threadTs);
      if (!pending) return "The person you act for has no pending job proposal in this thread.";
      proposalId = pending.id;
    }

    if (input.action === "show") {
      const proposal = await ownProposal(proposalId, ctx.userId);
      if (proposal?.status !== "pending") return "The person you act for has no such pending job proposal.";
      return `${(await showCard(proposal)) ? "Showed the current card in its thread." : "Could not show the card."}${note}`;
    }

    if (input.action === "cancel") {
      const result = await cancelJobProposal(proposalId, ctx.userId);
      return `${result.ok ? "Cancelled the job proposal." : result.error}${note}`;
    }

    if (input.action === "confirm") {
      const result = await confirmJobProposal(proposalId, ctx.userId);
      if (!result.ok) return `${result.error}${note}`;
      const first = result.firstRunAt ? `, first run ${formatLocal(result.firstRunAt)} (Warsaw time)` : "";
      const created = `Created ${result.proposal.kind} '${result.proposal.draft.title}' (${result.entityId})${first}.`;
      return result.announced
        ? `${created} A confirmation everyone in the thread sees is already posted there. Don't confirm it again: end with no-reply in a channel, or with a few words in a direct message.${note}`
        : `${created} The public confirmation could not be posted, so say in your reply only the title and when it runs, nothing else about it.`;
    }

    const { action: _action, proposal_id: _proposalId, ...changes } = input;
    const defined = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)) as DraftChanges;
    if (Object.keys(defined).length === 0) return "No fields were provided to update.";
    const result = await updateJobProposal(proposalId, ctx.userId, defined);
    if (!result.ok) {
      return `Could not update proposal: ${result.errors ? formatErrors(result.errors) : (result.error ?? "unknown error")}${note}`;
    }
    return `Updated the proposal and showed its current card in its thread.${note}`;
  },
});
