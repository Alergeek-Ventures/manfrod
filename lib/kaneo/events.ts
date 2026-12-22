import { and, asc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { db, tables } from "../db/index.ts";
import { EVENTS, sendEvent } from "../inngest/client.ts";

const { kaneoEvents } = tables;

export const KANEO_EVENTS = ["task.mentioned", "task.assigned", "task.commented"] as const;

export interface KaneoEvent {
  id: string;
  event: (typeof KANEO_EVENTS)[number];
  createdAt: string;
  workspaceId: string;
  projectId: string;
  taskId: string;
  actor: { id: string; name: string } | null;
  comment: { id: string; content: string } | null;
}

export interface EventBatch {
  id: string;
  events: KaneoEvent[];
  sessionId: string | null;
  startedAt: Date;
}

const ago = (now: Date, minutes: number) => new Date(now.getTime() - minutes * 60_000);

export async function recordEvent(event: KaneoEvent): Promise<boolean> {
  const inserted = await db
    .insert(kaneoEvents)
    .values({ id: event.id, taskId: event.taskId, actorId: event.actor?.id ?? null, payload: event })
    .onConflictDoNothing()
    .returning({ id: kaneoEvents.id });
  return inserted.length > 0;
}

export const dispatchTask = (taskId: string) => sendEvent(EVENTS.kaneoEventReceived, { taskId });

export async function claimBatch(taskId: string): Promise<string | null> {
  return db.transaction(async (tx) => {
    const waiting = and(eq(kaneoEvents.taskId, taskId), eq(kaneoEvents.status, "received"));
    const [first] = await tx
      .select()
      .from(kaneoEvents)
      .where(waiting)
      .orderBy(asc(kaneoEvents.receivedAt), asc(kaneoEvents.id))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!first) return null;
    const sameActor = first.actorId === null ? isNull(kaneoEvents.actorId) : eq(kaneoEvents.actorId, first.actorId);
    await tx.update(kaneoEvents).set({ status: "running", batchId: first.id, startedAt: new Date() }).where(and(waiting, sameActor));
    return first.id;
  });
}

export async function getBatch(batchId: string): Promise<EventBatch | null> {
  const rows = await db
    .select()
    .from(kaneoEvents)
    .where(and(eq(kaneoEvents.batchId, batchId), eq(kaneoEvents.status, "running")));
  if (rows.length === 0) return null;
  const events = rows.map((row) => row.payload as KaneoEvent).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { id: batchId, events, sessionId: rows[0].sessionId, startedAt: rows[0].startedAt! };
}

export async function saveSession(batchId: string, sessionId: string): Promise<void> {
  await db.update(kaneoEvents).set({ sessionId }).where(eq(kaneoEvents.batchId, batchId));
}

export async function finishBatch(batchId: string, status: "done" | "skipped" | "failed", outcome: string): Promise<void> {
  await db.update(kaneoEvents).set({ status, outcome }).where(eq(kaneoEvents.batchId, batchId));
}

export async function knownEventIds(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db.select({ id: kaneoEvents.id }).from(kaneoEvents).where(inArray(kaneoEvents.id, ids));
  return new Set(rows.map((row) => row.id));
}

export async function waitingTasks(minutes: number, now = new Date()): Promise<string[]> {
  const rows = await db
    .selectDistinct({ taskId: kaneoEvents.taskId })
    .from(kaneoEvents)
    .where(and(eq(kaneoEvents.status, "received"), lt(kaneoEvents.receivedAt, ago(now, minutes))));
  return rows.map((row) => row.taskId);
}

export async function stuckBatches(minutes: number, now = new Date()): Promise<string[]> {
  const rows = await db
    .selectDistinct({ batchId: kaneoEvents.batchId })
    .from(kaneoEvents)
    .where(and(eq(kaneoEvents.status, "running"), lt(kaneoEvents.startedAt, ago(now, minutes))));
  return rows.flatMap((row) => (row.batchId ? [row.batchId] : []));
}

export async function pruneKaneoEvents(days: number): Promise<void> {
  await db.delete(kaneoEvents).where(lt(kaneoEvents.receivedAt, sql`timezone('UTC'::text, now()) - make_interval(days => ${days})`));
}
