import { eq } from "drizzle-orm";
import { channelLanguage } from "../agent-settings.ts";
import { db, tables } from "../db/index.ts";
import { logger } from "../log.ts";
import { cost, type TokenUsage } from "../pricing.ts";
import { startThread } from "../proactive.ts";
import { post, type SlackBody } from "../slack/api.ts";
import { addUpdate } from "./index.ts";
import { MAX_COST_USD } from "./job-proposal-draft.ts";
import { logJobEvent } from "./job-records.ts";

const { recurringReminders, agentTasks } = tables;
const log = logger("Tasks.CostLimit");

export const COST_LIMIT_RAISE_ACTION_ID = "cost_limit_raise";
export const COST_LIMIT_ONCE_ACTION_ID = "cost_limit_once";
export const COST_LIMIT_DISMISS_ACTION_ID = "cost_limit_dismiss";
export const COST_LIMIT_ACTION_IDS: ReadonlySet<string> = new Set([
  COST_LIMIT_RAISE_ACTION_ID,
  COST_LIMIT_ONCE_ACTION_ID,
  COST_LIMIT_DISMISS_ACTION_ID,
]);

export interface CostScope {
  recurringReminderId: string | null;
  taskId: string | null;
}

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

export interface Budgeted {
  limit: number | null;
  ownerUserId: string;
  label: string;
}

const runs = new Map<string, CostRun>();

const positive = (value: string | null | undefined) => {
  const amount = value == null ? NaN : Number(value);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
};

export async function budgetedOf({ recurringReminderId, taskId }: CostScope): Promise<Budgeted | null> {
  if (recurringReminderId) {
    const [row] = await db
      .select({ limit: recurringReminders.maxCostUsd, ownerUserId: recurringReminders.userId, label: recurringReminders.name })
      .from(recurringReminders)
      .where(eq(recurringReminders.id, recurringReminderId))
      .limit(1);
    return row ? { ...row, limit: positive(row.limit) } : null;
  }
  if (!taskId) return null;
  const [row] = await db
    .select({ limit: agentTasks.maxCostUsd, ownerUserId: agentTasks.ownerUserId, label: agentTasks.title })
    .from(agentTasks)
    .where(eq(agentTasks.id, taskId))
    .limit(1);
  return row ? { ...row, limit: positive(row.limit) } : null;
}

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

export const raisedLimit = (limit: number) => Math.min(MAX_COST_USD, Math.max(limit * 2, limit + 1));

const usd = (amount: number) => `$${amount.toFixed(2)}`;

export function costLimitValue(scope: CostScope, limit: number): string {
  return JSON.stringify({ r: scope.recurringReminderId, t: scope.taskId, l: raisedLimit(limit) });
}

export function costLimitBlocks(run: Pick<CostRun, "scope" | "limit" | "spent">, label: string, language: string): SlackBody[] {
  const raised = raisedLimit(run.limit);
  const pl = language === "pl";
  const text = pl
    ? `:money_with_wings: Przerwałem *${label}*: to uruchomienie wydało ${usd(run.spent)}, a limit to ${usd(run.limit)} na uruchomienie. Co robimy?`
    : `:money_with_wings: I stopped *${label}*: this run spent ${usd(run.spent)} and the limit is ${usd(run.limit)} per run. What should I do?`;
  const value = costLimitValue(run.scope, run.limit);
  const button = (action_id: string, label: string, style?: "primary") => ({
    type: "button",
    action_id,
    text: { type: "plain_text", text: label },
    value,
    ...(style ? { style } : {}),
  });
  const canRaise = raised > run.limit;
  return [
    { type: "section", text: { type: "mrkdwn", text } },
    {
      type: "actions",
      elements: [
        ...(canRaise
          ? [
              button(COST_LIMIT_RAISE_ACTION_ID, pl ? `Zwiększ na stałe do ${usd(raised)}` : `Raise to ${usd(raised)} for good`, "primary"),
              button(COST_LIMIT_ONCE_ACTION_ID, pl ? `Dokończ jednorazowo (do ${usd(raised)})` : `Finish once (up to ${usd(raised)})`),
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
  const { code } = await channelLanguage(place.channel);
  const blocks = costLimitBlocks(run, budgeted.label, code);
  const sent = await post("chat.postMessage", { ...place, text: summary, blocks });
  if (!sent.ok) log.error(`Tasks.CostLimit: notice for ${scope.recurringReminderId ?? scope.taskId} failed: ${sent.error}`);
}
