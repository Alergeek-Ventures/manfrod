import { and, eq, isNull, lt, or } from "drizzle-orm";
import { db, tables } from "../db/index.ts";
import type { AvSessionWatch } from "../db/schema.ts";
import { enqueue } from "../jobs/index.ts";
import { checkDelay, WATCH_LIMIT_MS, WATCH_WINDOW_MS, type WatchMode } from "./pace.ts";

const { avSessionWatches } = tables;
const OVERDUE_MS = 5 * 60_000;

export interface WatchPlace {
  channelId: string;
  threadTs: string | null;
  runId: string | null;
}

export interface NewWatch extends WatchPlace {
  userId: string;
  sessionId: string;
  title: string | null;
  mode: WatchMode;
  goal: string;
  seenIdleAt: number;
  limitAt: Date | null;
}

const inPlace = ({ channelId, threadTs }: Pick<WatchPlace, "channelId" | "threadTs">) =>
  and(eq(avSessionWatches.channelId, channelId), threadTs ? eq(avSessionWatches.threadTs, threadTs) : isNull(avSessionWatches.threadTs));

const isActive = eq(avSessionWatches.status, "active");
const closed = (outcome: string) => ({ status: "closed", outcome, closedAt: new Date() });

export async function scheduleWatch(watch: Pick<AvSessionWatch, "id" | "checks" | "nextCheckAt" | "title" | "userId">): Promise<void> {
  await enqueue(
    "av_session_check",
    { watch_id: watch.id, check: watch.checks, title: watch.title, user_id: watch.userId },
    { scheduledAt: watch.nextCheckAt, uniqueKey: `av_session:${watch.id}:${watch.checks}` },
  );
}

export async function watchSession(input: NewWatch): Promise<AvSessionWatch> {
  const now = Date.now();
  const limitAt = input.limitAt ?? new Date(now + WATCH_LIMIT_MS);
  const watch = await db.transaction(async (tx) => {
    await tx
      .update(avSessionWatches)
      .set(closed("replaced"))
      .where(and(isActive, eq(avSessionWatches.userId, input.userId), eq(avSessionWatches.sessionId, input.sessionId), inPlace(input)));
    const [row] = await tx
      .insert(avSessionWatches)
      .values({
        ...input,
        limitAt,
        expiresAt: new Date(Math.min(now + WATCH_WINDOW_MS[input.mode], limitAt.getTime())),
        movedAt: new Date(now),
        activeAt: new Date(now),
        nextCheckAt: new Date(now + checkDelay(0)),
      })
      .returning();
    return row;
  });
  await scheduleWatch(watch);
  return watch;
}

export async function getWatch(id: string): Promise<AvSessionWatch | null> {
  const [watch] = await db.select().from(avSessionWatches).where(eq(avSessionWatches.id, id)).limit(1);
  return watch ?? null;
}

export async function closeWatch(watch: Pick<AvSessionWatch, "id">, outcome: string): Promise<void> {
  await db
    .update(avSessionWatches)
    .set(closed(outcome))
    .where(and(eq(avSessionWatches.id, watch.id), isActive));
}

export async function advanceWatch(watch: AvSessionWatch, changes: Partial<AvSessionWatch>): Promise<AvSessionWatch | null> {
  const [updated] = await db
    .update(avSessionWatches)
    .set({ ...changes, checks: watch.checks + 1 })
    .where(and(eq(avSessionWatches.id, watch.id), isActive, eq(avSessionWatches.checks, watch.checks)))
    .returning();
  return updated ?? null;
}

export async function stopWatches(userId: string, place: Pick<WatchPlace, "channelId" | "threadTs">, sessionId: string | null) {
  const here = inPlace(place);
  const mine = eq(avSessionWatches.userId, userId);
  return db
    .update(avSessionWatches)
    .set(closed("stopped"))
    .where(and(isActive, sessionId ? and(eq(avSessionWatches.sessionId, sessionId), or(mine, here)) : here))
    .returning({ sessionId: avSessionWatches.sessionId });
}

export async function reviveWatches(now = new Date()): Promise<number> {
  const overdue = await db
    .select()
    .from(avSessionWatches)
    .where(and(isActive, lt(avSessionWatches.nextCheckAt, new Date(now.getTime() - OVERDUE_MS))));
  for (const watch of overdue) {
    const revived = await advanceWatch(watch, { nextCheckAt: now });
    if (revived) await scheduleWatch(revived);
  }
  return overdue.length;
}

export async function pruneWatches(maxAgeDays: number): Promise<void> {
  await db.delete(avSessionWatches).where(lt(avSessionWatches.closedAt, new Date(Date.now() - maxAgeDays * 86_400_000)));
}
