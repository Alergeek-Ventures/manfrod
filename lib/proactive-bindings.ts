import { and, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { isUuid } from "./accounts.ts";
import { db, tables } from "./db/index.ts";

const { agentTasks, jobs, proactivePendingBindings, sentDms } = tables;
const TASK_KEY_PREFIX = "task:";
const PENDING_ORIGIN_PREFIX = "pending:";
const PENDING_HOURS = 48;

export const taskThreadKey = (taskId: string) => `${TASK_KEY_PREFIX}${taskId}`;
export const pendingOrigin = (runId: string) => `${PENDING_ORIGIN_PREFIX}${runId}`;

export async function addPendingBinding(runId: string, target: { taskId: string } | { jobId: number }): Promise<void> {
  await db.insert(proactivePendingBindings).values({ runId, ...target });
}

async function bindTasks(taskIds: string[], channelId: string, threadTs: string) {
  if (taskIds.length === 0) return;
  await db
    .update(agentTasks)
    .set({ channelId, threadTs, updatedAt: new Date() })
    .where(and(inArray(agentTasks.id, taskIds), isNull(agentTasks.threadTs)));
}

export async function bindRunRecords(runId: string, key: string | null, channelId: string, threadTs: string): Promise<void> {
  const pending = await db.select().from(proactivePendingBindings).where(eq(proactivePendingBindings.runId, runId));
  const keyedTask = key?.startsWith(TASK_KEY_PREFIX) ? key.slice(TASK_KEY_PREFIX.length) : null;
  const taskIds = [...pending.flatMap((row) => (row.taskId ? [row.taskId] : [])), ...(keyedTask && isUuid(keyedTask) ? [keyedTask] : [])];
  await bindTasks(taskIds, channelId, threadTs);
  const jobIds = pending.flatMap((row) => (row.jobId ? [row.jobId] : []));
  if (jobIds.length > 0) {
    await db
      .update(jobs)
      .set({ args: sql`${jobs.args} || ${JSON.stringify({ dm_channel_id: channelId, dm_thread_ts: threadTs })}::jsonb` })
      .where(inArray(jobs.id, jobIds));
  }
  if (pending.length > 0) await db.delete(proactivePendingBindings).where(eq(proactivePendingBindings.runId, runId));
  await db
    .update(sentDms)
    .set({ originThreadTs: threadTs })
    .where(and(eq(sentDms.originChannelId, channelId), eq(sentDms.originThreadTs, pendingOrigin(runId))));
}

export async function prunePendingBindings(): Promise<void> {
  await db
    .delete(proactivePendingBindings)
    .where(lt(proactivePendingBindings.insertedAt, sql`timezone('UTC'::text, now()) - make_interval(hours => ${PENDING_HOURS})`));
}
