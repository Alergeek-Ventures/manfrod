import { and, eq, isNull } from "drizzle-orm";
import { getUser, getUserBySlackId, isUuid } from "../accounts.ts";
import { channelLanguage } from "../agent-settings.ts";
import { db, tables } from "../db/index.ts";
import type { JobProposal, User } from "../db/schema.ts";
import { logger } from "../log.ts";
import { resolveAccess } from "../memory/access.ts";
import { ValidationError } from "../memory/nodes.ts";
import { announceReminderCreated, getRecurringReminderByName, insertRecurringReminder } from "../memory/reminders.ts";
import { scheduleReminder } from "../schedulers.ts";
import { fetchUserName, post, resolveChannel, respond, type SlackBody, type SlackResult } from "../slack/api.ts";
import { isChannelMember } from "../slack/membership.ts";
import { formatLocal } from "../time.ts";
import { insertTask, scheduleFirstCheck } from "./index.ts";
import {
  JOB_PROPOSAL_CANCEL_ACTION_ID,
  JOB_PROPOSAL_CONFIRM_ACTION_ID,
  JOB_PROPOSAL_EDIT_ACTION_ID,
  JOB_PROPOSAL_MODAL_CALLBACK_ID,
  mentionedIds,
  proposalAnnouncement,
  proposalBlocks,
  proposalModal,
  proposalText,
  readProposalSubmission,
  type ProposalSubmission,
} from "./job-proposal-card.ts";
import {
  changeErrors,
  cronProblem,
  DRAFT_LIMITS,
  foreignFields,
  nextRun,
  parseDraft,
  PROPOSAL_KINDS,
  recurringInstructions,
  taskPlan,
  type DraftChanges,
  type DraftErrors,
  type Proposal,
  type ProposalKind,
  type RecurringDraft,
  type TaskDraft,
  type TypedDraft,
} from "./job-proposal-draft.ts";
import { isDirectMessage, privateNote } from "./job-privacy.ts";
import { upsertJobRecord } from "./job-records.ts";

export {
  changeErrors,
  cronProblem,
  DRAFT_LIMITS,
  foreignFields,
  JOB_PROPOSAL_CANCEL_ACTION_ID,
  JOB_PROPOSAL_CONFIRM_ACTION_ID,
  JOB_PROPOSAL_EDIT_ACTION_ID,
  JOB_PROPOSAL_MODAL_CALLBACK_ID,
  nextRun,
  parseDraft,
  PROPOSAL_KINDS,
  proposalBlocks,
  proposalModal,
  proposalText,
  readProposalSubmission,
  recurringInstructions,
  taskPlan,
  type DraftChanges,
  type DraftErrors,
  type Proposal,
  type ProposalKind,
  type ProposalSubmission,
  type RecurringDraft,
  type TaskDraft,
};

const { jobProposals } = tables;
const log = logger("Tasks.JobProposals");
const MAX_SAVE_ATTEMPTS = 3;
const NOT_FOUND = { ok: false, reason: "not_found", error: "Nie znaleziono tej propozycji." } as const;
const ALREADY_DECIDED = { ok: false, reason: "already_decided", error: "Ta propozycja została już rozpatrzona." } as const;
const STALE = {
  ok: false,
  reason: "stale",
  error: "Ta propozycja zmieniła się w międzyczasie. Sprawdź aktualną kartę i zdecyduj jeszcze raz.",
} as const;

export const PROPOSAL_ACTION_IDS: ReadonlySet<string> = new Set([
  JOB_PROPOSAL_CONFIRM_ACTION_ID,
  JOB_PROPOSAL_EDIT_ACTION_ID,
  JOB_PROPOSAL_CANCEL_ACTION_ID,
]);

const asProposal = (row: JobProposal): Proposal => row as unknown as Proposal;

export async function ownProposal(id: string, userId: string): Promise<Proposal | null> {
  if (!isUuid(id) || !userId) return null;
  const [row] = await db
    .select()
    .from(jobProposals)
    .where(and(eq(jobProposals.id, id), eq(jobProposals.ownerUserId, userId)))
    .limit(1);
  return row ? asProposal(row) : null;
}

export async function ownPendingProposal(ownerUserId: string, channelId: string, threadTs: string | null): Promise<Proposal | null> {
  const [row] = await db
    .select()
    .from(jobProposals)
    .where(
      and(
        eq(jobProposals.ownerUserId, ownerUserId),
        eq(jobProposals.channelId, channelId),
        threadTs ? eq(jobProposals.threadTs, threadTs) : isNull(jobProposals.threadTs),
        eq(jobProposals.status, "pending"),
      ),
    )
    .limit(1);
  return row ? asProposal(row) : null;
}

async function saveDraft(proposal: Proposal, { kind, draft }: TypedDraft): Promise<Proposal | null> {
  const [updated] = await db
    .update(jobProposals)
    .set({ kind, draft, revision: proposal.revision + 1, updatedAt: new Date() })
    .where(and(eq(jobProposals.id, proposal.id), eq(jobProposals.status, "pending"), eq(jobProposals.revision, proposal.revision)))
    .returning();
  return updated ? asProposal(updated) : null;
}

async function resolveMentionNames(proposal: Proposal): Promise<Map<string, string>> {
  const ids = mentionedIds(proposal);
  if (ids.length === 0) return new Map();
  const entries = await Promise.all(
    ids.map(async (slackId) => {
      const name = (await getUserBySlackId(slackId))?.name ?? (await fetchUserName(slackId));
      return name ? ([slackId, name] as const) : null;
    }),
  );
  return new Map(entries.filter((entry): entry is readonly [string, string] => entry !== null));
}

interface CardDelivery {
  firstRunAt?: Date | null;
  responseUrl?: string | null;
}

const inThread = (proposal: Proposal) => ({
  channel: proposal.channelId,
  ...(proposal.threadTs ? { thread_ts: proposal.threadTs } : {}),
});

async function cardContent(proposal: Proposal, firstRunAt?: Date | null) {
  const names = await resolveMentionNames(proposal);
  return { text: proposalText(proposal), blocks: proposalBlocks(proposal, { names, firstRunAt }) };
}

async function postEphemeralCard(proposal: Proposal): Promise<SlackResult> {
  const owner = await getUser(proposal.ownerUserId);
  if (!owner) return { ok: false, error: "user_not_found" };
  return post("chat.postEphemeral", { ...inThread(proposal), user: owner.slackId, ...(await cardContent(proposal)) });
}

export async function showCard(proposal: Proposal, { firstRunAt, responseUrl }: CardDelivery = {}): Promise<boolean> {
  if (isDirectMessage(proposal.channelId)) {
    if (!proposal.messageTs) return false;
    const content = await cardContent(proposal, firstRunAt);
    return (await post("chat.update", { channel: proposal.channelId, ts: proposal.messageTs, ...content })).ok;
  }
  if (responseUrl) {
    const content = await cardContent(proposal, firstRunAt);
    if (await respond(responseUrl, { replace_original: true, ...content })) return true;
  }
  return proposal.status === "pending" ? (await postEphemeralCard(proposal)).ok : true;
}

async function refreshCard(proposal: Proposal, delivery: CardDelivery = {}): Promise<void> {
  const shown = await showCard(proposal, delivery).catch((error) => {
    log.error(`Tasks.JobProposals: card of ${proposal.id} failed: ${(error as Error).message}`);
    return true;
  });
  if (!shown) log.warn(`Tasks.JobProposals: card of ${proposal.id} was not refreshed`);
}

async function announceCreated(proposal: Proposal, firstRunAt: Date | null): Promise<boolean> {
  try {
    const [{ code }, names] = await Promise.all([channelLanguage(proposal.channelId), resolveMentionNames(proposal)]);
    const sent = await post("chat.postMessage", { ...inThread(proposal), text: proposalAnnouncement(proposal, firstRunAt, code, names) });
    if (!sent.ok) log.error(`Tasks.JobProposals: confirmation of ${proposal.id} failed: ${sent.error}`);
    return sent.ok;
  } catch (error) {
    log.error(`Tasks.JobProposals: confirmation of ${proposal.id} failed: ${(error as Error).message}`);
    return false;
  }
}

async function checkChannelMembership(
  ownerSlackId: string,
  channel: string,
  opts: { allowDm?: boolean } = {},
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const resolved = await resolveChannel(channel);
  if (!resolved.ok) return { ok: false, error: `Nie znaleziono kanału: ${channel}` };
  if (!opts.allowDm && resolved.id.startsWith("D")) {
    return { ok: false, error: "Podaj kanał, nie wiadomość prywatną (DM)." };
  }
  if (!(await isChannelMember(resolved.id, ownerSlackId))) {
    return { ok: false, error: `Właściciel propozycji nie należy do kanału ${channel}.` };
  }
  return { ok: true, id: resolved.id };
}

async function validateDraftAccess(
  owner: User,
  kind: ProposalKind,
  draft: RecurringDraft | TaskDraft,
): Promise<{ ok: true; targetChannelId: string | null } | { ok: false; errors: DraftErrors }> {
  if (draft.notify_channel) {
    const notify = await checkChannelMembership(owner.slackId, draft.notify_channel, { allowDm: false });
    if (!notify.ok) return { ok: false, errors: { notify_channel: notify.error } };
  }
  if (kind === "task") {
    const taskDraft = draft as TaskDraft;
    if (taskDraft.target_channel) {
      if (!taskDraft.target_thread_ts) {
        return { ok: false, errors: { target_thread_ts: "Podaj thread_ts wątku w docelowym kanale." } };
      }
      const target = await checkChannelMembership(owner.slackId, taskDraft.target_channel, { allowDm: true });
      if (!target.ok) return { ok: false, errors: { target_channel: target.error } };
      return { ok: true, targetChannelId: target.id };
    }
  }
  return { ok: true, targetChannelId: null };
}

export type ProposeJobResult = { ok: true; proposal: Proposal; replaced: boolean } | { ok: false; errors?: DraftErrors; error?: string };

export async function proposeJob(input: {
  ownerUserId: string;
  channelId: string;
  threadTs: string | null;
  kind: ProposalKind;
  draft: object;
}): Promise<ProposeJobResult> {
  const parsed = parseDraft(input.kind, input.draft);
  if (!parsed.ok) return { ok: false, errors: parsed.errors };
  const owner = await getUser(input.ownerUserId);
  if (!owner) return { ok: false, error: "Nie znam Twojego konta." };
  const access = await validateDraftAccess(owner, parsed.kind, parsed.draft);
  if (!access.ok) return { ok: false, errors: access.errors };
  if (parsed.kind === "recurring") {
    const taken = await getRecurringReminderByName(parsed.draft.name);
    if (taken) return { ok: false, errors: { name: `Nazwa '${parsed.draft.name}' jest już zajęta, wybierz inną.` } };
  }

  for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt += 1) {
    const existing = await ownPendingProposal(input.ownerUserId, input.channelId, input.threadTs);
    if (existing) {
      const proposal = await saveDraft(existing, parsed);
      if (proposal) {
        await refreshCard(proposal);
        return { ok: true, proposal, replaced: true };
      }
      if ((await ownProposal(existing.id, input.ownerUserId))?.status === "pending") break;
      continue;
    }
    const [created] = await db
      .insert(jobProposals)
      .values({
        kind: parsed.kind,
        status: "pending",
        ownerUserId: input.ownerUserId,
        channelId: input.channelId,
        threadTs: input.threadTs,
        draft: parsed.draft,
      })
      .onConflictDoNothing()
      .returning();
    if (created) return postProposalCard(asProposal(created));
  }
  return {
    ok: false,
    error: "The pending proposal was edited at the same time. Change only the fields you need with update-job-proposal.",
  };
}

async function postProposalCard(proposal: Proposal): Promise<ProposeJobResult> {
  const direct = isDirectMessage(proposal.channelId);
  const sent = direct
    ? await post("chat.postMessage", { ...inThread(proposal), ...(await cardContent(proposal)) })
    : await postEphemeralCard(proposal);
  if (!sent.ok) {
    await db.update(jobProposals).set({ status: "cancelled", updatedAt: new Date() }).where(eq(jobProposals.id, proposal.id));
    return { ok: false, error: sent.error };
  }
  if (!direct) return { ok: true, proposal, replaced: false };
  const messageTs = sent.body.ts as string;
  const [saved] = await db
    .update(jobProposals)
    .set({ messageTs, updatedAt: new Date() })
    .where(eq(jobProposals.id, proposal.id))
    .returning();
  const posted = saved ? asProposal(saved) : { ...proposal, messageTs };
  if (posted.revision !== proposal.revision || posted.status !== "pending") await refreshCard(posted);
  return { ok: true, proposal: posted, replaced: false };
}

export type UpdateProposalResult =
  | { ok: true; proposal: Proposal }
  | { ok: false; reason: "not_found" | "already_decided" | "stale" | "invalid"; error?: string; errors?: DraftErrors };

export async function updateJobProposal(proposalId: string, actorUserId: string, changes: DraftChanges): Promise<UpdateProposalResult> {
  for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt += 1) {
    const result = await mergeChanges(proposalId, actorUserId, changes);
    if (result.ok) await refreshCard(result.proposal);
    if (result.ok || result.reason !== "stale") return result;
  }
  return { ok: false, reason: "stale", error: "Ta propozycja jest właśnie zmieniana, spróbuj ponownie za chwilę." };
}

async function mergeChanges(proposalId: string, actorUserId: string, changes: DraftChanges): Promise<UpdateProposalResult> {
  const proposal = await ownProposal(proposalId, actorUserId);
  if (!proposal) return NOT_FOUND;
  if (proposal.status !== "pending") return ALREADY_DECIDED;
  const foreign = foreignFields(proposal.kind, changes);
  if (foreign.length > 0) {
    return {
      ok: false,
      reason: "invalid",
      error: `Pola nie pasują do typu '${proposal.kind}': ${foreign.join(", ")}.`,
    };
  }
  const defined = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined));
  const parsed = parseDraft(proposal.kind, { ...proposal.draft, ...defined });
  if (!parsed.ok) return { ok: false, reason: "invalid", errors: parsed.errors };
  const owner = await getUser(actorUserId);
  if (!owner) return NOT_FOUND;
  const access = await validateDraftAccess(owner, parsed.kind, parsed.draft);
  if (!access.ok) return { ok: false, reason: "invalid", errors: access.errors };
  if (parsed.kind === "recurring") {
    const taken = await getRecurringReminderByName(parsed.draft.name);
    if (taken) return { ok: false, reason: "invalid", errors: { name: `Nazwa '${parsed.draft.name}' jest już zajęta, wybierz inną.` } };
  }

  const saved = await saveDraft(proposal, parsed);
  return saved ? { ok: true, proposal: saved } : { ok: false, reason: "stale" };
}

export type ConfirmProposalResult =
  | { ok: true; proposal: Proposal; entityId: string; firstRunAt: Date | null; announced: boolean }
  | { ok: false; reason: "not_found" | "already_decided" | "stale" | "invalid"; error: string };

function formatValidationErrors(errors: DraftErrors): string {
  return Object.entries(errors)
    .map(([field, message]) => `${field}: ${message}`)
    .join("; ");
}

export interface Decision {
  revision?: number;
  responseUrl?: string | null;
}

export async function confirmJobProposal(
  proposalId: string,
  actorUserId: string,
  { revision, responseUrl }: Decision = {},
): Promise<ConfirmProposalResult> {
  const proposal = await ownProposal(proposalId, actorUserId);
  if (!proposal) return NOT_FOUND;
  if (proposal.status !== "pending") return ALREADY_DECIDED;
  if (revision !== undefined && revision !== proposal.revision) return STALE;
  const owner = await getUser(actorUserId);
  if (!owner) return NOT_FOUND;
  const parsed = parseDraft(proposal.kind, proposal.draft);
  if (!parsed.ok) return { ok: false, reason: "invalid", error: formatValidationErrors(parsed.errors) };
  const access = await validateDraftAccess(owner, parsed.kind, parsed.draft);
  if (!access.ok) return { ok: false, reason: "invalid", error: formatValidationErrors(access.errors) };

  const taskTarget =
    parsed.kind === "task"
      ? {
          channelId: access.targetChannelId ?? proposal.channelId,
          threadTs: access.targetChannelId ? parsed.draft.target_thread_ts : (proposal.threadTs ?? proposal.messageTs),
          ...(await resolveAccess(owner.id, access.targetChannelId ?? proposal.channelId)),
        }
      : null;

  const now = new Date();
  const firstCheckAt =
    parsed.kind === "task" && parsed.draft.first_check_at && new Date(parsed.draft.first_check_at) > now
      ? new Date(parsed.draft.first_check_at)
      : null;

  let committed:
    | { kind: "recurring"; proposal: Proposal; reminder: Awaited<ReturnType<typeof insertRecurringReminder>> }
    | { kind: "task"; proposal: Proposal; task: Awaited<ReturnType<typeof insertTask>> }
    | null;

  try {
    committed = await db.transaction(async (tx) => {
      const [claimed] = await tx
        .update(jobProposals)
        .set({ status: "created", decidedByUserId: owner.id, decidedAt: now, updatedAt: now })
        .where(and(eq(jobProposals.id, proposalId), eq(jobProposals.status, "pending"), eq(jobProposals.revision, proposal.revision)))
        .returning();
      if (!claimed) return null;

      if (parsed.kind === "recurring") {
        const reminder = await insertRecurringReminder(tx, owner.id, {
          name: parsed.draft.name,
          cron: parsed.draft.cron,
          instructions: recurringInstructions(parsed.draft),
          timezone: parsed.draft.timezone,
        });
        for (const seed of parsed.draft.initial_records) {
          await upsertJobRecord(reminder.id, { recordKey: seed.record_key, label: seed.label, data: seed.data }, tx);
        }
        const [linked] = await tx
          .update(jobProposals)
          .set({ createdEntityId: reminder.id, updatedAt: now })
          .where(eq(jobProposals.id, claimed.id))
          .returning();
        return { kind: "recurring" as const, proposal: asProposal(linked ?? { ...claimed, createdEntityId: reminder.id }), reminder };
      }

      const task = await insertTask(tx, {
        ownerUserId: owner.id,
        title: parsed.draft.title,
        goal: parsed.draft.goal,
        successCriteria: parsed.draft.success_criteria,
        plan: taskPlan(parsed.draft),
        channelId: taskTarget!.channelId,
        threadTs: taskTarget!.threadTs,
        readableLevels: taskTarget!.readableLevels,
        writeAccess: taskTarget!.writeAccess,
        checkEveryMinutes: parsed.draft.check_every_minutes,
        firstCheckAt,
        deadline: parsed.draft.deadline ? new Date(parsed.draft.deadline) : null,
        maxChecks: parsed.draft.max_checks,
      });
      const [linked] = await tx
        .update(jobProposals)
        .set({ createdEntityId: task.id, updatedAt: now })
        .where(eq(jobProposals.id, claimed.id))
        .returning();
      return { kind: "task" as const, proposal: asProposal(linked ?? { ...claimed, createdEntityId: task.id }), task };
    });
  } catch (error) {
    if (error instanceof ValidationError) {
      return { ok: false, reason: "invalid", error: formatValidationErrors(error.errors) };
    }
    throw error;
  }

  if (!committed) return (await ownProposal(proposalId, actorUserId))?.status === "pending" ? STALE : ALREADY_DECIDED;

  const firstRunAt = committed.kind === "recurring" ? nextRun(parsed.draft as RecurringDraft) : committed.task.nextCheckAt;
  if (committed.kind === "recurring") announceReminderCreated(committed.reminder);
  try {
    if (committed.kind === "recurring") await scheduleReminder(committed.reminder);
    else await scheduleFirstCheck(committed.task);
  } catch (error) {
    log.error(
      `Tasks.JobProposals: scheduling ${committed.proposal.createdEntityId} failed, a cron retries it: ${(error as Error).message}`,
    );
  }

  const announced = await announceCreated(committed.proposal, firstRunAt);
  await refreshCard(committed.proposal, { firstRunAt, responseUrl });
  return { ok: true, proposal: committed.proposal, entityId: committed.proposal.createdEntityId!, firstRunAt, announced };
}

export type CancelProposalResult =
  { ok: true; proposal: Proposal } | { ok: false; reason: "not_found" | "already_decided" | "stale"; error: string };

export async function cancelJobProposal(
  proposalId: string,
  actorUserId: string,
  { revision, responseUrl }: Decision = {},
): Promise<CancelProposalResult> {
  const proposal = await ownProposal(proposalId, actorUserId);
  if (!proposal) return NOT_FOUND;
  if (proposal.status !== "pending") return ALREADY_DECIDED;
  if (revision !== undefined && revision !== proposal.revision) return STALE;
  const now = new Date();
  const [cancelled] = await db
    .update(jobProposals)
    .set({ status: "cancelled", decidedByUserId: actorUserId, decidedAt: now, updatedAt: now })
    .where(
      and(
        eq(jobProposals.id, proposalId),
        eq(jobProposals.status, "pending"),
        revision === undefined ? undefined : eq(jobProposals.revision, revision),
      ),
    )
    .returning();
  if (!cancelled) return (await ownProposal(proposalId, actorUserId))?.status === "pending" ? STALE : ALREADY_DECIDED;
  const next = asProposal(cancelled);
  await refreshCard(next, { responseUrl });
  return { ok: true, proposal: next };
}

async function tell(slackUserId: string | undefined, place: { channelId?: string; threadTs?: string | null }, text: string): Promise<void> {
  if (!slackUserId || !place.channelId) return;
  await post("chat.postEphemeral", {
    channel: place.channelId,
    user: slackUserId,
    text,
    ...(place.threadTs ? { thread_ts: place.threadTs } : {}),
  });
}

export async function handleProposalAction(payload: SlackBody): Promise<void> {
  const action = payload.actions?.[0] ?? {};
  const [proposalId, shownRevision] = String(action.value ?? "").split(":");
  const slackUserId: string | undefined = payload.user?.id;
  const actor = await getUserBySlackId(slackUserId);
  const proposal = actor && (await ownProposal(proposalId, actor.id));
  if (!actor || !proposal) {
    const threadTs = payload.message?.thread_ts ?? payload.container?.thread_ts;
    return tell(slackUserId, { channelId: payload.channel?.id, threadTs }, NOT_FOUND.error);
  }

  const revision = Number(shownRevision || NaN);
  const responseUrl: string | null = payload.response_url ?? null;
  const refuse = async (message: string) => {
    await refreshCard((await ownProposal(proposalId, actor.id)) ?? proposal, { responseUrl });
    await tell(slackUserId, proposal, message);
  };
  if (proposal.status !== "pending") return refuse(ALREADY_DECIDED.error);
  if (revision !== proposal.revision) return refuse(STALE.error);

  switch (action.action_id) {
    case JOB_PROPOSAL_EDIT_ACTION_ID: {
      const opened = await post("views.open", { trigger_id: payload.trigger_id, view: proposalModal(proposal) });
      if (!opened.ok) log.error(`Tasks.JobProposals: views.open failed for ${proposal.id}: ${opened.error}`);
      return;
    }
    case JOB_PROPOSAL_CONFIRM_ACTION_ID: {
      const result = await confirmJobProposal(proposalId, actor.id, { revision, responseUrl });
      return result.ok ? undefined : refuse(result.error);
    }
    case JOB_PROPOSAL_CANCEL_ACTION_ID: {
      const result = await cancelJobProposal(proposalId, actor.id, { revision, responseUrl });
      return result.ok ? undefined : refuse(result.error);
    }
  }
}

export async function handleProposalSubmission(payload: SlackBody, submission: ProposalSubmission): Promise<void> {
  const actor = await getUserBySlackId(payload.user?.id);
  if (!actor || Object.keys(submission.changes).length === 0) return;
  const result = await updateJobProposal(submission.proposalId, actor.id, submission.changes);
  if (result.ok) return;
  const message = result.error ?? formatValidationErrors(result.errors ?? {});
  log.warn(`Tasks.JobProposals: modal submission failed for ${submission.proposalId}: ${result.reason}`);
  const place = (await ownProposal(submission.proposalId, actor.id)) ?? modalPlace(payload);
  await tell(actor.slackId, place, `:warning: Nie udało się zapisać zmian: ${message}`);
}

function modalPlace(payload: SlackBody): { channelId?: string; threadTs?: string | null } {
  try {
    return JSON.parse(payload.view?.private_metadata || "{}") as { channelId?: string; threadTs?: string | null };
  } catch {
    return {};
  }
}

function proposalSchedule(proposal: Proposal): string {
  if (proposal.kind === "recurring") {
    const { name, cron, timezone, initial_records } = proposal.draft;
    const seeds = initial_records.map((record) => record.record_key).join(", ");
    return `name: ${name}\ncron: ${cron} (${timezone})${seeds ? `\ninitial_records (${initial_records.length}): ${seeds}` : ""}`;
  }
  const { check_every_minutes, max_checks, deadline, target_channel, target_thread_ts } = proposal.draft;
  return `check_every_minutes: ${check_every_minutes}${max_checks ? `, max_checks: ${max_checks}` : ""}${deadline ? `, deadline: ${formatLocal(new Date(deadline))}` : ""}${target_channel ? `\ntarget: ${target_channel} (${target_thread_ts})` : ""}`;
}

export async function pendingProposalPrompt(sessionKey: string | null, userId: string): Promise<string> {
  const [channelId, threadTs] = sessionKey?.split(":") ?? [];
  if (!channelId || !threadTs) return "";
  const proposal = await ownPendingProposal(userId, channelId, threadTs);
  if (!proposal) return "";
  const { draft } = proposal;
  return `[Pending job proposal of the person writing to you now]
An unconfirmed ${proposal.kind === "recurring" ? "recurring job" : "long-running task"} proposal (${proposal.id}), shown to them as an interactive card in this thread (including any edits they made in the Slack modal):
- Title: ${draft.title}
- Goal: ${draft.goal}
- Success criteria: ${draft.success_criteria}
- Schedule: ${proposalSchedule(proposal)}
- Budget / limits: ${draft.budget_summary}
- People: ${draft.target_people.join(", ") || "(only the owner)"}
- Results channel: ${draft.notify_channel ?? "(default)"}
- Instructions: ${draft.instructions}

If they ask to change any field, call update-job-proposal with action "update". If they explicitly confirm in chat ("ok", "stwórz", "dawaj"), call it with action "confirm". If they want to drop it, call it with action "cancel". If they can't see the card any more, call it with action "show".${privateNote(channelId)}`;
}
