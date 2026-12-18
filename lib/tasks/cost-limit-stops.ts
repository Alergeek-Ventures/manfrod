import { and, eq, or } from "drizzle-orm";
import { db, tables } from "../db/index.ts";
import type { CostLimitStop } from "../db/schema.ts";
import { MAX_COST_USD } from "./job-proposal-draft.ts";

const { recurringReminders, agentTasks, costLimitStops } = tables;

export interface CostScope {
  recurringReminderId: string | null;
  taskId: string | null;
}

export interface Budgeted {
  limit: number | null;
  ownerUserId: string;
  label: string;
}

export const positive = (value: string | null | undefined) => {
  const amount = value == null ? NaN : Number(value);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
};

export const suggestedLimit = (limit: number) => Math.min(MAX_COST_USD, Math.ceil(limit * 130 - 1e-6) / 100);

export const usd = (amount: number) => `$${amount.toFixed(2)}`;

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

export async function pendingStopInThread(ownerUserId: string, channelId: string, threadTs: string): Promise<CostLimitStop | null> {
  const [row] = await db
    .select()
    .from(costLimitStops)
    .where(
      and(
        eq(costLimitStops.ownerUserId, ownerUserId),
        eq(costLimitStops.channelId, channelId),
        eq(costLimitStops.status, "pending"),
        or(eq(costLimitStops.threadTs, threadTs), eq(costLimitStops.messageTs, threadTs)),
      ),
    )
    .limit(1);
  return row ?? null;
}

export const scopeOf = (stop: CostLimitStop): CostScope => ({ recurringReminderId: stop.recurringReminderId, taskId: stop.taskId });

export async function pendingCostStopPrompt(sessionKey: string | null, userId: string): Promise<string> {
  const [channelId, threadTs] = sessionKey?.split(":") ?? [];
  if (!channelId || !threadTs || !userId) return "";
  const stop = await pendingStopInThread(userId, channelId, threadTs);
  if (!stop) return "";
  const budgeted = await budgetedOf(scopeOf(stop));
  if (!budgeted) return "";
  const limit = Number(stop.limitUsd);
  return `[Run stopped by its cost limit]
The last run of ${stop.recurringReminderId ? "the recurring job" : "the task"} '${budgeted.label}' in this thread was stopped after spending ${usd(Number(stop.spentUsd))} of its ${usd(limit)} limit per run, and the person writing to you now owns it. When they say what to do, call resolve-cost-limit: "raise" changes the limit for good and finishes the run, "once" finishes only this run with a higher limit, "leave" waits for the next run. Use the amount they name (up to ${usd(MAX_COST_USD)}); without one it is ${usd(suggestedLimit(limit))}. If it's unclear whether they mean for good or just this once, ask.`;
}
