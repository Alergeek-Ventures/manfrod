import { eq } from "drizzle-orm";
import { db, tables } from "../db/index.ts";
import { logger } from "../log.ts";
import { cost, type TokenUsage } from "../pricing.ts";
import { addUpdate } from "./index.ts";
import { logJobEvent } from "./job-records.ts";

const { recurringReminders, agentTasks } = tables;
const log = logger("Tasks.CostLimit");

export interface CostScope {
  recurringReminderId: string | null;
  taskId: string | null;
}

interface Run {
  scope: CostScope;
  limit: number;
  spent: number;
  model: string | null;
  stopped: boolean;
}

const runs = new Map<string, Run>();

export async function costLimitOf({ recurringReminderId, taskId }: CostScope): Promise<number | null> {
  const [row] = recurringReminderId
    ? await db
        .select({ limit: recurringReminders.maxCostUsd })
        .from(recurringReminders)
        .where(eq(recurringReminders.id, recurringReminderId))
        .limit(1)
    : taskId
      ? await db.select({ limit: agentTasks.maxCostUsd }).from(agentTasks).where(eq(agentTasks.id, taskId)).limit(1)
      : [];
  const limit = row?.limit == null ? null : Number(row.limit);
  return limit !== null && limit > 0 ? limit : null;
}

export async function startCostTracking(sessionId: string, scope: CostScope): Promise<void> {
  runs.delete(sessionId);
  if (!scope.recurringReminderId && !scope.taskId) return;
  const limit = await costLimitOf(scope);
  if (limit !== null) runs.set(sessionId, { scope, limit, spent: 0, model: null, stopped: false });
}

export function noteModel(sessionId: string, model: string): void {
  const run = runs.get(sessionId);
  if (run) run.model = model.replace(/^openrouter\//, "");
}

export function addCost(sessionId: string, usage: TokenUsage & { costUsd?: number | null }): Run | null {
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

export async function recordCostStop({ scope, limit, spent }: Run): Promise<void> {
  const summary = `Run stopped after spending $${spent.toFixed(2)} of its $${limit.toFixed(2)} cost limit per run.`;
  log.warn(`Tasks.CostLimit: ${scope.recurringReminderId ?? scope.taskId}: ${summary}`);
  if (scope.recurringReminderId) {
    await logJobEvent(scope.recurringReminderId, { kind: "cost_limit", summary, data: { limit_usd: limit, spent_usd: spent } });
  } else if (scope.taskId) {
    await addUpdate(scope.taskId, summary);
  }
}
