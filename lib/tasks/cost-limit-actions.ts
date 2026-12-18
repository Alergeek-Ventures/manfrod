import { getUserBySlackId } from "../accounts.ts";
import { runRecurringJob } from "../jobs/execute.ts";
import { logger } from "../log.ts";
import { post, respond, type SlackBody } from "../slack/api.ts";
import {
  budgetedOf,
  COST_LIMIT_DISMISS_ACTION_ID,
  COST_LIMIT_ONCE_ACTION_ID,
  COST_LIMIT_RAISE_ACTION_ID,
  setCostLimit,
  type CostScope,
} from "./cost-limit.ts";
import { MAX_COST_USD } from "./job-proposal-draft.ts";
import { runTaskCheck } from "./run.ts";

const log = logger("Tasks.CostLimit");

function readValue(value: unknown): { scope: CostScope; raised: number } | null {
  try {
    const { r, t, l } = JSON.parse(String(value ?? "")) as { r?: string | null; t?: string | null; l?: number };
    const raised = Number(l);
    if ((!r && !t) || !Number.isFinite(raised) || raised <= 0) return null;
    return { scope: { recurringReminderId: r ?? null, taskId: r ? null : (t ?? null) }, raised: Math.min(raised, MAX_COST_USD) };
  } catch {
    return null;
  }
}

async function tell(payload: SlackBody, text: string): Promise<void> {
  const channel = payload.channel?.id;
  if (!channel || !payload.user?.id) return;
  const threadTs = payload.message?.thread_ts ?? payload.container?.thread_ts;
  await post("chat.postEphemeral", { channel, user: payload.user.id, text, ...(threadTs ? { thread_ts: threadTs } : {}) });
}

export async function handleCostLimitAction(payload: SlackBody): Promise<void> {
  const action = payload.actions?.[0] ?? {};
  const read = readValue(action.value);
  const actor = await getUserBySlackId(payload.user?.id);
  const budgeted = read && actor ? await budgetedOf(read.scope) : null;
  if (!read || !actor || !budgeted || budgeted.ownerUserId !== actor.id) {
    return tell(payload, "Tylko osoba, do której należy ten job, może zmienić jego limit.");
  }
  const amount = `$${read.raised.toFixed(2)}`;
  const done = (text: string) =>
    payload.response_url
      ? respond(payload.response_url, { replace_original: true, text, blocks: [{ type: "section", text: { type: "mrkdwn", text } }] })
      : Promise.resolve(false);

  switch (action.action_id) {
    case COST_LIMIT_DISMISS_ACTION_ID:
      await done(`:money_with_wings: *${budgeted.label}*: zostawiam limit, dokończę przy następnym uruchomieniu.`);
      return;
    case COST_LIMIT_RAISE_ACTION_ID:
      await setCostLimit(read.scope, read.raised);
      await done(`:money_with_wings: *${budgeted.label}*: limit to teraz ${amount} na uruchomienie, kończę to, co zostało.`);
      break;
    case COST_LIMIT_ONCE_ACTION_ID:
      await done(`:money_with_wings: *${budgeted.label}*: kończę to, co zostało, tym razem z limitem ${amount}.`);
      break;
    default:
      return;
  }
  const rerun = { costLimitUsd: read.raised };
  try {
    if (read.scope.recurringReminderId) await runRecurringJob(read.scope.recurringReminderId, actor.id, rerun);
    else if (read.scope.taskId) await runTaskCheck(read.scope.taskId, rerun);
  } catch (error) {
    log.error(`Tasks.CostLimit: rerun of ${read.scope.recurringReminderId ?? read.scope.taskId} failed: ${(error as Error).message}`);
    await tell(payload, "Nie udało się wznowić uruchomienia, spróbuj za chwilę.");
  }
}
