import { and, count, eq, gte, lt, sql } from "drizzle-orm";
import { db, tables } from "./db/index.ts";
import { logger } from "./log.ts";

const { proactivePosts } = tables;
const log = logger("ProactiveBudget");

export const DAILY_POSTS_PER_RECIPIENT = 6;
export const JOB_POST_GAP_MINUTES = 50;
export const THREAD_REUSE_DAYS = 7;
export const RECURRING_KEY_PREFIX = "recurring:";
const POST_HISTORY_HOURS = 48;

const since = (minutes: number) => sql`timezone('UTC'::text, now()) - make_interval(mins => ${minutes})`;

export interface ProactivePost {
  channelId: string;
  key: string | null;
  kind: string;
  runId: string;
}

export interface ProactiveClaim {
  id: number;
  fresh: boolean;
}

type Verdict = ProactiveClaim | "daily_limit" | "job_limit";

export async function claimProactivePost(postAttempt: ProactivePost): Promise<ProactiveClaim | null> {
  const verdict = await db.transaction(async (tx): Promise<Verdict> => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`proactive_posts:${postAttempt.channelId}`}))`);
    const [claimed] = await tx
      .select({ id: proactivePosts.id })
      .from(proactivePosts)
      .where(eq(proactivePosts.runId, postAttempt.runId))
      .limit(1);
    if (claimed) return { id: claimed.id, fresh: false };
    const [today] = await tx
      .select({ posts: count() })
      .from(proactivePosts)
      .where(and(eq(proactivePosts.channelId, postAttempt.channelId), gte(proactivePosts.postedAt, since(24 * 60))));
    if ((today?.posts ?? 0) >= DAILY_POSTS_PER_RECIPIENT) return "daily_limit";
    if (postAttempt.key) {
      const [recent] = await tx
        .select({ posts: count() })
        .from(proactivePosts)
        .where(
          and(
            eq(proactivePosts.channelId, postAttempt.channelId),
            eq(proactivePosts.threadKey, postAttempt.key),
            gte(proactivePosts.postedAt, since(JOB_POST_GAP_MINUTES)),
          ),
        );
      if ((recent?.posts ?? 0) > 0) return "job_limit";
    }
    const [row] = await tx
      .insert(proactivePosts)
      .values({ channelId: postAttempt.channelId, threadKey: postAttempt.key, kind: postAttempt.kind, runId: postAttempt.runId })
      .returning({ id: proactivePosts.id });
    return { id: row.id, fresh: true };
  });
  if (typeof verdict === "object") return verdict;
  const reason =
    verdict === "daily_limit"
      ? `${DAILY_POSTS_PER_RECIPIENT} messages started on its own in the last 24 hours`
      : `a message from job '${postAttempt.key}' in the last ${JOB_POST_GAP_MINUTES} minutes`;
  log.warn(`ProactiveBudget: dropped a ${postAttempt.kind} message to ${postAttempt.channelId}: the recipient already got ${reason}`);
  return null;
}

export async function releaseProactivePost(claim: ProactiveClaim | null): Promise<void> {
  if (claim?.fresh) await db.delete(proactivePosts).where(eq(proactivePosts.id, claim.id));
}

export async function pruneProactivePosts(): Promise<void> {
  await db.delete(proactivePosts).where(lt(proactivePosts.postedAt, since(POST_HISTORY_HOURS * 60)));
}
