import { and, asc, eq, isNull } from "drizzle-orm";
import { getUser, getUserBySlackId, isAdmin, isUuid } from "../accounts.ts";
import { db, tables } from "../db/index.ts";
import type { JobProposal, User } from "../db/schema.ts";
import { logger } from "../log.ts";
import { resolveAccess } from "../memory/access.ts";
import { ValidationError } from "../memory/nodes.ts";
import { announceReminderCreated, getRecurringReminderByName, insertRecurringReminder } from "../memory/reminders.ts";
import { scheduleReminder } from "../schedulers.ts";
import { fetchUserName, post, resolveChannel, type SlackBody } from "../slack/api.ts";
import { isChannelMember } from "../slack/membership.ts";
import { formatLocal } from "../time.ts";
import { insertTask, scheduleFirstCheck } from "./index.ts";
import {
  JOB_PROPOSAL_CANCEL_ACTION_ID,
  JOB_PROPOSAL_CONFIRM_ACTION_ID,
  JOB_PROPOSAL_EDIT_ACTION_ID,
  JOB_PROPOSAL_MODAL_CALLBACK_ID,
  mentionedIds,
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

export const PROPOSAL_ACTION_IDS: ReadonlySet<string> = new Set([
  JOB_PROPOSAL_CONFIRM_ACTION_ID,
  JOB_PROPOSAL_EDIT_ACTION_ID,
  JOB_PROPOSAL_CANCEL_ACTION_ID,
]);

const asProposal = (row: JobProposal): Proposal => row as unknown as Proposal;

export const canEditProposal = (proposal: Pick<JobProposal, "ownerUserId">, actor: Pick<User, "id" | "role"> | null | undefined): boolean =>
  Boolean(actor && (actor.id === proposal.ownerUserId || isAdmin(actor)));

export async function getProposal(id: string): Promise<Proposal | null> {
  if (!isUuid(id)) return null;
  const [row] = await db.select().from(jobProposals).where(eq(jobProposals.id, id)).limit(1);
  return row ? asProposal(row) : null;
}

const pendingInThread = (channelId: string, threadTs: string | null) =>
  and(
    eq(jobProposals.channelId, channelId),
    threadTs ? eq(jobProposals.threadTs, threadTs) : isNull(jobProposals.threadTs),
    eq(jobProposals.status, "pending"),
  );

export async function pendingProposalsInThread(channelId: string, threadTs: string | null): Promise<Proposal[]> {
  const rows = await db.select().from(jobProposals).where(pendingInThread(channelId, threadTs)).orderBy(asc(jobProposals.insertedAt));
  return rows.map(asProposal);
}

export async function ownPendingProposal(ownerUserId: string, channelId: string, threadTs: string | null): Promise<Proposal | null> {
  const [row] = await db
    .select()
    .from(jobProposals)
    .where(and(pendingInThread(channelId, threadTs), eq(jobProposals.ownerUserId, ownerUserId)))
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

async function refreshCard(proposal: Proposal, firstRunAt?: Date | null): Promise<void> {
  if (!proposal.messageTs) return;
  const names = await resolveMentionNames(proposal);
  const updated = await post("chat.update", {
    channel: proposal.channelId,
    ts: proposal.messageTs,
    text: proposalText(proposal),
    blocks: proposalBlocks(proposal, { names, firstRunAt }),
  });
  if (!updated.ok) log.warn(`Tasks.JobProposals: chat.update failed for ${proposal.id}: ${updated.error}`);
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
      if ((await getProposal(existing.id))?.status === "pending") break;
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
  const names = await resolveMentionNames(proposal);
  const sent = await post("chat.postMessage", {
    channel: proposal.channelId,
    ...(proposal.threadTs ? { thread_ts: proposal.threadTs } : {}),
    text: proposalText(proposal),
    blocks: proposalBlocks(proposal, { names }),
  });
  if (!sent.ok) {
    await db.update(jobProposals).set({ status: "cancelled", updatedAt: new Date() }).where(eq(jobProposals.id, proposal.id));
    return { ok: false, error: sent.error };
  }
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
  | { ok: false; reason: "not_found" | "forbidden" | "already_decided" | "stale" | "invalid"; error?: string; errors?: DraftErrors };

export async function updateJobProposal(proposalId: string, actorUserId: string, changes: DraftChanges): Promise<UpdateProposalResult> {
  for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt += 1) {
    const result = await mergeChanges(proposalId, actorUserId, changes);
    if (result.ok) await refreshCard(result.proposal);
    if (result.ok || result.reason !== "stale") return result;
  }
  return { ok: false, reason: "stale", error: "Propozycja jest właśnie zmieniana przez kogoś innego, spróbuj ponownie za chwilę." };
}

async function mergeChanges(proposalId: string, actorUserId: string, changes: DraftChanges): Promise<UpdateProposalResult> {
  const proposal = await getProposal(proposalId);
  if (!proposal) return { ok: false, reason: "not_found", error: "Nie znaleziono tej propozycji." };
  const actor = await getUser(actorUserId);
  if (!canEditProposal(proposal, actor)) {
    return { ok: false, reason: "forbidden", error: "Tylko autor propozycji albo admin może ją edytować." };
  }
  if (proposal.status !== "pending") {
    return { ok: false, reason: "already_decided", error: "Ta propozycja została już rozpatrzona." };
  }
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
  const owner = await getUser(proposal.ownerUserId);
  if (!owner) return { ok: false, reason: "not_found", error: "Nie znaleziono autora propozycji." };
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
  | { ok: true; proposal: Proposal; entityId: string; firstRunAt: Date | null }
  | { ok: false; reason: "not_found" | "forbidden" | "already_decided" | "stale" | "invalid"; error: string };

function formatValidationErrors(errors: DraftErrors): string {
  return Object.entries(errors)
    .map(([field, message]) => `${field}: ${message}`)
    .join("; ");
}

export async function confirmJobProposal(proposalId: string, actorUserId: string): Promise<ConfirmProposalResult> {
  const proposal = await getProposal(proposalId);
  if (!proposal) return { ok: false, reason: "not_found", error: "Nie znaleziono tej propozycji." };
  const actor = await getUser(actorUserId);
  if (!canEditProposal(proposal, actor)) {
    return { ok: false, reason: "forbidden", error: "Tylko autor propozycji albo admin może ją zatwierdzić." };
  }
  if (proposal.status !== "pending") {
    return {
      ok: false,
      reason: "already_decided",
      error: proposal.status === "created" ? "Ta propozycja została już utworzona." : "Ta propozycja została już anulowana.",
    };
  }
  const owner = await getUser(proposal.ownerUserId);
  if (!owner) return { ok: false, reason: "not_found", error: "Nie znaleziono autora propozycji." };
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
        .set({ status: "created", decidedByUserId: actor!.id, decidedAt: now, updatedAt: now })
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

  if (!committed) {
    const latest = await getProposal(proposalId);
    if (latest && latest.status === "pending") {
      return {
        ok: false,
        reason: "stale",
        error: "Propozycja została przed chwilą zmieniona — sprawdź zaktualizowaną kartę i zatwierdź ponownie.",
      };
    }
    return { ok: false, reason: "already_decided", error: "Ta propozycja została już rozpatrzona." };
  }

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

  await refreshCard(committed.proposal, firstRunAt);
  return { ok: true, proposal: committed.proposal, entityId: committed.proposal.createdEntityId!, firstRunAt };
}

export type CancelProposalResult =
  { ok: true; proposal: Proposal } | { ok: false; reason: "not_found" | "forbidden" | "already_decided"; error: string };

export async function cancelJobProposal(proposalId: string, actorUserId: string): Promise<CancelProposalResult> {
  const proposal = await getProposal(proposalId);
  if (!proposal) return { ok: false, reason: "not_found", error: "Nie znaleziono tej propozycji." };
  const actor = await getUser(actorUserId);
  if (!canEditProposal(proposal, actor)) {
    return { ok: false, reason: "forbidden", error: "Tylko autor propozycji albo admin może ją anulować." };
  }
  if (proposal.status !== "pending") {
    return { ok: false, reason: "already_decided", error: "Ta propozycja została już rozpatrzona." };
  }
  const now = new Date();
  const [cancelled] = await db
    .update(jobProposals)
    .set({ status: "cancelled", decidedByUserId: actor!.id, decidedAt: now, updatedAt: now })
    .where(and(eq(jobProposals.id, proposalId), eq(jobProposals.status, "pending")))
    .returning();
  if (!cancelled) return { ok: false, reason: "already_decided", error: "Ta propozycja została już rozpatrzona." };
  const next = asProposal(cancelled);
  await refreshCard(next);
  return { ok: true, proposal: next };
}

function ephemeral(payload: SlackBody, text: string) {
  const channel = payload.channel?.id;
  const user = payload.user?.id;
  if (!channel || !user) return;
  const threadTs = payload.message?.thread_ts ?? payload.container?.thread_ts;
  return post("chat.postEphemeral", { channel, user, text, ...(threadTs ? { thread_ts: threadTs } : {}) });
}

export async function handleProposalAction(payload: SlackBody): Promise<void> {
  const action = payload.actions?.[0] ?? {};
  const actionId = String(action.action_id ?? "");
  const proposalId = String(action.value ?? "");
  const actor = await getUserBySlackId(payload.user?.id);
  if (!actor) {
    await ephemeral(payload, "Nie znam Twojego konta.");
    return;
  }

  if (actionId === JOB_PROPOSAL_EDIT_ACTION_ID) {
    const proposal = await getProposal(proposalId);
    if (!proposal || proposal.status !== "pending") {
      await ephemeral(payload, "Ta propozycja nie jest już aktywna.");
      return;
    }
    if (!canEditProposal(proposal, actor)) {
      await ephemeral(payload, "Tylko autor propozycji albo admin może ją edytować.");
      return;
    }
    const opened = await post("views.open", { trigger_id: payload.trigger_id, view: proposalModal(proposal) });
    if (!opened.ok) log.error(`Tasks.JobProposals: views.open failed for ${proposal.id}: ${opened.error}`);
    return;
  }

  if (actionId === JOB_PROPOSAL_CONFIRM_ACTION_ID) {
    const result = await confirmJobProposal(proposalId, actor.id);
    if (!result.ok) await ephemeral(payload, result.error);
    return;
  }

  if (actionId === JOB_PROPOSAL_CANCEL_ACTION_ID) {
    const result = await cancelJobProposal(proposalId, actor.id);
    if (!result.ok) await ephemeral(payload, result.error);
  }
}

export async function handleProposalSubmission(payload: SlackBody, submission: ProposalSubmission): Promise<void> {
  const actor = await getUserBySlackId(payload.user?.id);
  if (!actor || Object.keys(submission.changes).length === 0) return;
  const result = await updateJobProposal(submission.proposalId, actor.id, submission.changes);
  if (!result.ok) {
    const message = result.error ?? formatValidationErrors(result.errors ?? {});
    log.warn(`Tasks.JobProposals: modal submission failed for ${submission.proposalId}: ${message}`);
    let fallback: { channelId?: string; threadTs?: string | null } = {};
    try {
      fallback = JSON.parse(payload.view?.private_metadata || "{}") as { channelId?: string; threadTs?: string | null };
    } catch {
      fallback = {};
    }
    const proposal = await getProposal(submission.proposalId);
    const channel = proposal?.channelId ?? fallback.channelId;
    const threadTs = proposal?.threadTs ?? fallback.threadTs ?? undefined;
    if (channel) {
      await post("chat.postEphemeral", {
        channel,
        user: actor.slackId,
        text: `:warning: Nie udało się zapisać zmian: ${message}`,
        ...(threadTs ? { thread_ts: threadTs } : {}),
      });
    }
  }
}

async function describePending(proposal: Proposal, userId: string): Promise<string> {
  const { draft } = proposal;
  const owner =
    proposal.ownerUserId === userId ? "the person writing to you now" : ((await getUser(proposal.ownerUserId))?.name ?? "unknown");
  const schedule =
    proposal.kind === "recurring"
      ? `name: ${proposal.draft.name}\ncron: ${proposal.draft.cron} (${proposal.draft.timezone})${proposal.draft.initial_records.length > 0 ? `\ninitial_records (${proposal.draft.initial_records.length}): ${proposal.draft.initial_records.map((record) => record.record_key).join(", ")}` : ""}`
      : `check_every_minutes: ${proposal.draft.check_every_minutes}${proposal.draft.max_checks ? `, max_checks: ${proposal.draft.max_checks}` : ""}${proposal.draft.deadline ? `, deadline: ${formatLocal(new Date(proposal.draft.deadline))}` : ""}${proposal.draft.target_channel ? `\ntarget: ${proposal.draft.target_channel} (${proposal.draft.target_thread_ts})` : ""}`;
  return `${proposal.kind === "recurring" ? "Recurring job" : "Long-running task"} proposal ${proposal.id}, owner: ${owner}
- Title: ${draft.title}
- Goal: ${draft.goal}
- Success criteria: ${draft.success_criteria}
- Schedule: ${schedule}
- Budget / limits: ${draft.budget_summary}
- People: ${draft.target_people.join(", ") || "(only the owner)"}
- Results channel: ${draft.notify_channel ?? "(default)"}
- Instructions: ${draft.instructions}`;
}

export async function pendingProposalPrompt(sessionKey: string | null, userId: string): Promise<string> {
  const [channelId, threadTs] = sessionKey?.split(":") ?? [];
  if (!channelId || !threadTs) return "";
  const proposals = await pendingProposalsInThread(channelId, threadTs);
  if (proposals.length === 0) return "";
  return `[Pending job proposals in this thread]
Each is unconfirmed and already shown as an interactive card in this thread (including any edits made in the Slack modal):

${(await Promise.all(proposals.map((proposal) => describePending(proposal, userId)))).join("\n\n")}

If the person writing asks to change any field of their own proposal, call update-job-proposal with action "update" so the existing card updates in place. If they explicitly confirm in chat ("ok", "stwórz", "dawaj"), call it with action "confirm". If they want to drop it, call it with action "cancel". Without proposal_id it acts only on their own proposal. Pass proposal_id of someone else's proposal only when they clearly name that one; a bare "ok" never refers to it.`;
}
