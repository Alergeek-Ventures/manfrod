import { and, eq } from "drizzle-orm";
import { getUserBySlackId } from "../accounts.ts";
import { channelLanguage } from "../agent-settings.ts";
import { db, tables } from "../db/index.ts";
import type { CostLimitStop } from "../db/schema.ts";
import { runRecurringJob } from "../jobs/execute.ts";
import { logger } from "../log.ts";
import { post, type SlackBody } from "../slack/api.ts";
import {
  COST_LIMIT_DISMISS_ACTION_ID,
  COST_LIMIT_ONCE_ACTION_ID,
  COST_LIMIT_RAISE_ACTION_ID,
  costLimitText,
  setCostLimit,
} from "./cost-limit.ts";
import { budgetedOf, scopeOf, suggestedLimit, usd } from "./cost-limit-stops.ts";
import { MAX_COST_USD } from "./job-proposal-draft.ts";
import { runTaskCheck } from "./run.ts";

const { costLimitStops } = tables;
const log = logger("Tasks.CostLimit");

export const COST_DECISIONS = ["raise", "once", "leave"] as const;
export type CostDecision = (typeof COST_DECISIONS)[number];

const STATUS: Record<CostDecision, string> = { raise: "raised", once: "once", leave: "left" };

export type ResolveResult = { ok: true; label: string; amount: number | null } | { ok: false; error: string };

const NOT_FOUND = "There is no run stopped by its cost limit in this thread that belongs to the person you act for.";

async function ownStop(stopId: string, ownerUserId: string): Promise<CostLimitStop | null> {
  const [row] = await db
    .select()
    .from(costLimitStops)
    .where(and(eq(costLimitStops.id, stopId), eq(costLimitStops.ownerUserId, ownerUserId)))
    .limit(1);
  return row ?? null;
}

function outcome(decision: CostDecision, label: string, amount: number | null, language: string): string {
  const pl = language === "pl";
  if (decision === "leave")
    return pl
      ? `:money_with_wings: *${label}*: zostawiam limit, dokończę przy następnym uruchomieniu.`
      : `:money_with_wings: *${label}*: keeping the limit, I'll pick it up on the next run.`;
  if (decision === "raise")
    return pl
      ? `:money_with_wings: *${label}*: limit to teraz ${usd(amount!)} na uruchomienie, kończę to, co zostało.`
      : `:money_with_wings: *${label}*: the limit is now ${usd(amount!)} per run, finishing what is left.`;
  return pl
    ? `:money_with_wings: *${label}*: kończę to, co zostało, tym razem z limitem ${usd(amount!)}.`
    : `:money_with_wings: *${label}*: finishing what is left, this time with a ${usd(amount!)} limit.`;
}

export async function resolveCostStop(
  stopId: string,
  actorUserId: string,
  decision: CostDecision,
  requested: number | null = null,
): Promise<ResolveResult> {
  const stop = await ownStop(stopId, actorUserId);
  if (!stop || stop.status !== "pending") return { ok: false, error: NOT_FOUND };
  const budgeted = await budgetedOf(scopeOf(stop));
  if (!budgeted || budgeted.ownerUserId !== actorUserId) return { ok: false, error: NOT_FOUND };
  const limit = Number(stop.limitUsd);
  const amount = decision === "leave" ? null : (requested ?? suggestedLimit(limit));
  if (amount !== null && (!Number.isFinite(amount) || amount <= 0 || amount > MAX_COST_USD)) {
    return { ok: false, error: `The amount must be between $0.01 and ${usd(MAX_COST_USD)}.` };
  }
  const [claimed] = await db
    .update(costLimitStops)
    .set({ status: STATUS[decision], updatedAt: new Date() })
    .where(and(eq(costLimitStops.id, stop.id), eq(costLimitStops.status, "pending")))
    .returning();
  if (!claimed) return { ok: false, error: "This stop was already decided." };

  if (decision === "raise") await setCostLimit(scopeOf(stop), amount!);
  if (stop.messageTs) {
    const { code } = await channelLanguage(stop.channelId);
    const text = `${costLimitText({ limit, spent: Number(stop.spentUsd) }, budgeted.label, code)}\n${outcome(decision, budgeted.label, amount, code)}`;
    await post("chat.update", {
      channel: stop.channelId,
      ts: stop.messageTs,
      text,
      blocks: [{ type: "section", text: { type: "mrkdwn", text } }],
    });
  }
  if (amount !== null) {
    const rerun = { costLimitUsd: amount };
    if (stop.recurringReminderId) await runRecurringJob(stop.recurringReminderId, actorUserId, rerun);
    else if (stop.taskId) await runTaskCheck(stop.taskId, rerun);
  }
  return { ok: true, label: budgeted.label, amount };
}

const DECISION_OF: Record<string, CostDecision> = {
  [COST_LIMIT_RAISE_ACTION_ID]: "raise",
  [COST_LIMIT_ONCE_ACTION_ID]: "once",
  [COST_LIMIT_DISMISS_ACTION_ID]: "leave",
};

export async function handleCostLimitAction(payload: SlackBody): Promise<void> {
  const action = payload.actions?.[0] ?? {};
  const decision = DECISION_OF[action.action_id];
  const actor = await getUserBySlackId(payload.user?.id);
  const result =
    decision && actor
      ? await resolveCostStop(String(action.value ?? ""), actor.id, decision).catch((error) => {
          log.error(`Tasks.CostLimit: ${decision} failed: ${(error as Error).message}`);
          return { ok: false as const, error: "Nie udało się, spróbuj za chwilę." };
        })
      : { ok: false as const, error: NOT_FOUND };
  if (result.ok || !payload.channel?.id || !payload.user?.id) return;
  const threadTs = payload.message?.thread_ts ?? payload.container?.thread_ts;
  await post("chat.postEphemeral", {
    channel: payload.channel.id,
    user: payload.user.id,
    text: result.error === NOT_FOUND ? "Tylko osoba, do której należy ten job, może zdecydować o jego limicie." : result.error,
    ...(threadTs ? { thread_ts: threadTs } : {}),
  });
}
