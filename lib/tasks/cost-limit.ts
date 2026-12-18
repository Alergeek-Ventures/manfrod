import { and, eq } from "drizzle-orm";
import { channelLanguage } from "../agent-settings.ts";
import { db, tables } from "../db/index.ts";
import { logger } from "../log.ts";
import { cost, type TokenUsage } from "../pricing.ts";
import { startThread } from "../proactive.ts";
import { post, type SlackBody } from "../slack/api.ts";
import { addUpdate } from "./index.ts";
import { logJobEvent } from "./job-records.ts";
import { budgetedOf, positive, suggestedLimit, usd, type CostScope } from "./cost-limit-stops.ts";

export type { CostScope };

const { recurringReminders, agentTasks, costLimitStops } = tables;
const log = logger("Tasks.CostLimit");

export const COST_LIMIT_RAISE_ACTION_ID = "cost_limit_raise";
export const COST_LIMIT_ONCE_ACTION_ID = "cost_limit_once";
export const COST_LIMIT_DISMISS_ACTION_ID = "cost_limit_dismiss";
export const COST_LIMIT_ACTION_IDS: ReadonlySet<string> = new Set([
  COST_LIMIT_RAISE_ACTION_ID,
  COST_LIMIT_ONCE_ACTION_ID,
  COST_LIMIT_DISMISS_ACTION_ID,
]);

export interface RunTarget {
  channelId: string | null;
  threadTs: string | null;
  key: string | null;
}

export interface CostRun {
  scope: CostScope;
  target: RunTarget;
  limit: number;
  spent: number;
  model: string | null;
  stopped: boolean;
}

const runs = new Map<string, CostRun>();

export async function setCostLimit({ recurringReminderId, taskId }: CostScope, usd: number): Promise<void> {
  const maxCostUsd = usd.toFixed(2);
  if (recurringReminderId)
    await db.update(recurringReminders).set({ maxCostUsd, updatedAt: new Date() }).where(eq(recurringReminders.id, recurringReminderId));
  else if (taskId) await db.update(agentTasks).set({ maxCostUsd, updatedAt: new Date() }).where(eq(agentTasks.id, taskId));
}

export async function startCostTracking(
  sessionId: string,
  scope: CostScope,
  target: RunTarget,
  override: string | null = null,
): Promise<void> {
  runs.delete(sessionId);
  if (!scope.recurringReminderId && !scope.taskId) return;
  const limit = positive(override) ?? (await budgetedOf(scope))?.limit ?? null;
  if (limit !== null) runs.set(sessionId, { scope, target, limit, spent: 0, model: null, stopped: false });
}

export function noteModel(sessionId: string, model: string): void {
  const run = runs.get(sessionId);
  if (run) run.model = model.replace(/^openrouter\//, "");
}

export function addCost(sessionId: string, usage: TokenUsage & { costUsd?: number | null }): CostRun | null {
  const run = runs.get(sessionId);
  if (!run || run.stopped) return null;
  run.spent += usage.costUsd ?? cost(run.model, usage);
  if (run.spent < run.limit) return null;
  run.stopped = true;
  return run;
}

export function stopCostTracking(sessionId: string): void {
  runs.delete(sessionId);
}

export function costLimitText(stop: { limit: number; spent: number }, label: string, language: string): string {
  return language === "pl"
    ? `:money_with_wings: Przerwałem *${label}*: to uruchomienie wydało ${usd(stop.spent)}, a limit to ${usd(stop.limit)} na uruchomienie. Kliknij albo odpisz tutaj, co robimy, np. „zwiększ do $5 na stałe” albo „dokończ za $3”.`
    : `:money_with_wings: I stopped *${label}*: this run spent ${usd(stop.spent)} and the limit is ${usd(stop.limit)} per run. Click or reply here with what to do, e.g. "raise it to $5 for good" or "finish it for $3".`;
}

export function costLimitBlocks(stop: { id: string; limit: number; spent: number }, label: string, language: string): SlackBody[] {
  const suggested = suggestedLimit(stop.limit);
  const pl = language === "pl";
  const button = (action_id: string, text: string, style?: "primary") => ({
    type: "button",
    action_id,
    text: { type: "plain_text", text },
    value: stop.id,
    ...(style ? { style } : {}),
  });
  return [
    { type: "section", text: { type: "mrkdwn", text: costLimitText(stop, label, language) } },
    {
      type: "actions",
      elements: [
        ...(suggested > stop.limit
          ? [
              button(
                COST_LIMIT_RAISE_ACTION_ID,
                pl ? `Zwiększ na stałe do ${usd(suggested)}` : `Raise to ${usd(suggested)} for good`,
                "primary",
              ),
              button(
                COST_LIMIT_ONCE_ACTION_ID,
                pl ? `Dokończ jednorazowo (do ${usd(suggested)})` : `Finish once (up to ${usd(suggested)})`,
              ),
            ]
          : []),
        button(COST_LIMIT_DISMISS_ACTION_ID, pl ? "Zostaw" : "Leave it"),
      ],
    },
  ];
}

async function noticeThread(
  { channelId, threadTs, key }: RunTarget,
  label: string,
): Promise<{ channel: string; thread_ts?: string } | null> {
  if (!channelId) return null;
  if (threadTs) return { channel: channelId, thread_ts: threadTs };
  if (!key) return { channel: channelId };
  const started = await startThread(channelId, label, key);
  return started.ok ? { channel: channelId, thread_ts: started.threadTs } : { channel: channelId };
}

const scopeMatch = ({ recurringReminderId, taskId }: CostScope) =>
  recurringReminderId ? eq(costLimitStops.recurringReminderId, recurringReminderId) : eq(costLimitStops.taskId, taskId ?? "");

export async function recordCostStop(run: CostRun): Promise<void> {
  const { scope, limit, spent } = run;
  const summary = `Run stopped after spending ${usd(spent)} of its ${usd(limit)} cost limit per run.`;
  log.warn(`Tasks.CostLimit: ${scope.recurringReminderId ?? scope.taskId}: ${summary}`);
  if (scope.recurringReminderId) {
    await logJobEvent(scope.recurringReminderId, { kind: "cost_limit", summary, data: { limit_usd: limit, spent_usd: spent } });
  } else if (scope.taskId) {
    await addUpdate(scope.taskId, summary);
  }
  const budgeted = await budgetedOf(scope);
  const place = await noticeThread(run.target, budgeted?.label ?? "");
  if (!budgeted || !place) return;
  await db
    .update(costLimitStops)
    .set({ status: "left", updatedAt: new Date() })
    .where(and(scopeMatch(scope), eq(costLimitStops.status, "pending")));
  const [stop] = await db
    .insert(costLimitStops)
    .values({
      ownerUserId: budgeted.ownerUserId,
      recurringReminderId: scope.recurringReminderId,
      taskId: scope.recurringReminderId ? null : scope.taskId,
      channelId: place.channel,
      threadTs: place.thread_ts ?? null,
      limitUsd: limit.toFixed(2),
      spentUsd: spent.toFixed(2),
    })
    .returning();
  const { code } = await channelLanguage(place.channel);
  const sent = await post("chat.postMessage", {
    ...place,
    text: summary,
    blocks: costLimitBlocks({ id: stop.id, limit, spent }, budgeted.label, code),
  });
  if (!sent.ok) {
    log.error(`Tasks.CostLimit: notice for ${scope.recurringReminderId ?? scope.taskId} failed: ${sent.error}`);
    return;
  }
  await db
    .update(costLimitStops)
    .set({ messageTs: sent.body.ts as string })
    .where(eq(costLimitStops.id, stop.id));
}
