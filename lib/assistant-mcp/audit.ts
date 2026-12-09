import { and, count, eq, gte, ne } from "drizzle-orm";
import { db, tables } from "../db/index.ts";
import { logger } from "../log.ts";

const { assistantMcpCalls } = tables;
const log = logger("AssistantMcp");

export type CallOutcome =
  "pending" | "ok" | "working" | "input_required" | "failed" | "rate_limited" | "refused" | "busy" | "invalid_input";

export interface CallRecord {
  tokenId: string;
  userId: string;
  tool: string;
  outcome: CallOutcome;
  conversationId?: string | null;
  durationMs?: number | null;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export const RATE_LIMITS: Record<string, { perMinute: number; perDay: number }> = {
  ask_manfrod: { perMinute: 10, perDay: 200 },
  get_manfrod_reply: { perMinute: 60, perDay: 2000 },
};

export async function recordCall(call: CallRecord): Promise<string | null> {
  try {
    const [row] = await db
      .insert(assistantMcpCalls)
      .values({
        tokenId: call.tokenId,
        userId: call.userId,
        tool: call.tool,
        outcome: call.outcome,
        conversationId: call.conversationId ?? null,
        durationMs: call.durationMs ?? null,
      })
      .returning({ id: assistantMcpCalls.id });
    return row?.id ?? null;
  } catch (error) {
    log.error(`AssistantMcp: could not record call: ${(error as Error).message}`);
    return null;
  }
}

export async function finishCall(id: string, outcome: CallOutcome, durationMs: number, conversationId?: string | null): Promise<void> {
  try {
    await db
      .update(assistantMcpCalls)
      .set({ outcome, durationMs, ...(conversationId ? { conversationId } : {}) })
      .where(eq(assistantMcpCalls.id, id));
  } catch (error) {
    log.error(`AssistantMcp: could not finish call: ${(error as Error).message}`);
  }
}

export async function countRecentCalls(tokenId: string, tool: string, sinceMs: number): Promise<number> {
  const since = new Date(Date.now() - sinceMs);
  const [row] = await db
    .select({ total: count() })
    .from(assistantMcpCalls)
    .where(
      and(
        eq(assistantMcpCalls.tokenId, tokenId),
        eq(assistantMcpCalls.tool, tool),
        gte(assistantMcpCalls.insertedAt, since),
        ne(assistantMcpCalls.outcome, "rate_limited"),
      ),
    );
  return row?.total ?? 0;
}

export async function rateLimited(tokenId: string, tool: string): Promise<string | null> {
  const limit = RATE_LIMITS[tool];
  if (!limit) return null;
  if ((await countRecentCalls(tokenId, tool, MINUTE_MS)) > limit.perMinute) {
    return `Rate limit reached: at most ${limit.perMinute} calls to ${tool} per minute. Try again shortly.`;
  }
  if ((await countRecentCalls(tokenId, tool, DAY_MS)) > limit.perDay) {
    return `Rate limit reached: at most ${limit.perDay} calls to ${tool} per day. Try again later.`;
  }
  return null;
}
