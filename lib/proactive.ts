import { and, desc, eq, gte, sql } from "drizzle-orm";
import { getUser } from "./accounts.ts";
import { internalLanguage } from "./agent-settings.ts";
import { PROACTIVE_ATTRIBUTES, type ProactiveRun } from "./agent/context.ts";
import { threadTitle } from "./agent/titles.ts";
import { db, tables } from "./db/index.ts";
import { EVENTS, sendEvent } from "./inngest/client.ts";
import { agentRuntime, type HandoffAuth } from "./inngest/runtime.ts";
import { logger } from "./log.ts";
import { readOnlyAccess } from "./memory/access.ts";
import { THREAD_REUSE_DAYS } from "./proactive-limits.ts";
import { deleteMessage, post } from "./slack/api.ts";

const { proactiveThreads } = tables;
const log = logger("Proactive");
const TITLE_SOURCE_LIMIT = 4000;

export type ProactiveResult = { ok: true } | { ok: false; error: string };

export async function sendProactive(userId: string, prompt: string): Promise<ProactiveResult> {
  const user = await getUser(userId);
  if (!user) return { ok: false, error: "user_not_found" };
  if (!user.slackDmChannelId) {
    log.warn(`Proactive: user ${userId} has no DM channel, skipping proactive message`);
    return { ok: false, error: "no_dm_channel" };
  }
  const queued = await sendEvent(EVENTS.proactiveRequested, { userId, prompt });
  return queued ? { ok: true } : { ok: false, error: "queue_unavailable" };
}

export function userAuth(userId: string, slackUserId: string, attributes: Record<string, string | string[]> = {}): HandoffAuth {
  return {
    authenticator: "manfrod",
    principalType: "user",
    principalId: userId,
    attributes: { userId, slackUserId, ...attributes },
  };
}

export async function proactiveTitle(source: string, inOwnLanguage = false): Promise<string> {
  const text = source.replace(/^\[[^\]\n]*\]\s*/, "");
  return inOwnLanguage ? threadTitle(text) : threadTitle(text, await internalLanguage());
}

export async function startThread(
  channel: string,
  title: string,
  key: string | null = null,
  runId: string | null = null,
): Promise<ThreadResult> {
  const result = await post("chat.postMessage", { channel, text: title });
  if (!result.ok) return { ok: false, error: result.error };
  const threadTs = result.body.ts as string;
  await db
    .insert(proactiveThreads)
    .values({ channelId: channel, threadTs, titled: true, threadKey: key, runId, lastPostedAt: sql`timezone('UTC'::text, now())` })
    .onConflictDoNothing();
  return { ok: true, threadTs };
}

export type ThreadResult = { ok: true; threadTs: string } | { ok: false; error: string };

export interface ProactiveOptions {
  kind?: string;
  capped?: boolean;
  key?: string | null;
  titleSource?: string;
  titleInOwnLanguage?: boolean;
  attributes?: Record<string, string | string[]>;
}

export async function proactiveAccess(
  userId: string,
  channelId: string,
  attributes: Record<string, string | string[]> = {},
): Promise<{ readableLevels: string[]; writeAccess: string[] }> {
  const kept = (value: string | string[] | undefined) => (Array.isArray(value) && value.length > 0 ? value : null);
  const readableLevels = kept(attributes.readableLevels);
  const writeAccess = kept(attributes.writeAccess);
  if (readableLevels && writeAccess) return { readableLevels, writeAccess };
  const resolved = await readOnlyAccess(userId, channelId);
  return { readableLevels: readableLevels ?? resolved.readableLevels, writeAccess: writeAccess ?? resolved.writeAccess };
}

export function proactiveAuth(
  userId: string,
  slackUserId: string,
  target: { channelId: string; threadTs: string | null },
  options: ProactiveOptions,
): HandoffAuth {
  return userAuth(userId, slackUserId, {
    ...options.attributes,
    kind: options.kind ?? "proactive",
    channelId: target.channelId,
    ...(target.threadTs ? { threadTs: target.threadTs } : {}),
    [PROACTIVE_ATTRIBUTES.flag]: "1",
    ...(options.key ? { [PROACTIVE_ATTRIBUTES.key]: options.key } : {}),
    ...(options.titleSource ? { [PROACTIVE_ATTRIBUTES.titleSource]: options.titleSource.slice(0, TITLE_SOURCE_LIMIT) } : {}),
    ...(options.titleInOwnLanguage ? { [PROACTIVE_ATTRIBUTES.titleInOwnLanguage]: "1" } : {}),
    ...(options.capped === false ? { [PROACTIVE_ATTRIBUTES.uncapped]: "1" } : {}),
  });
}

export async function keyedThread(channel: string, key: string): Promise<string | null> {
  const [row] = await db
    .select({ threadTs: proactiveThreads.threadTs })
    .from(proactiveThreads)
    .where(
      and(
        eq(proactiveThreads.channelId, channel),
        eq(proactiveThreads.threadKey, key),
        gte(proactiveThreads.insertedAt, sql`timezone('UTC'::text, now()) - make_interval(days => ${THREAD_REUSE_DAYS})`),
      ),
    )
    .orderBy(desc(proactiveThreads.lastPostedAt))
    .limit(1);
  return row?.threadTs ?? null;
}

export async function deliverProactive(userId: string, prompt: string, options: ProactiveOptions = {}): Promise<ProactiveResult> {
  const user = await getUser(userId);
  if (!user?.slackDmChannelId) return { ok: false, error: "no_dm_channel" };
  const channelId = user.slackDmChannelId;
  const threadTs = options.key ? await keyedThread(channelId, options.key) : null;
  const attributes = { ...options.attributes, ...(await proactiveAccess(userId, channelId, options.attributes)) };
  await agentRuntime().sendToSlack(
    threadTs ? { channelId, threadTs } : { channelId },
    prompt,
    proactiveAuth(userId, user.slackId, { channelId, threadTs }, { ...options, attributes, titleSource: options.titleSource ?? prompt }),
  );
  return { ok: true };
}

export async function continueProactive(
  userId: string,
  prompt: string,
  thread: { channelId: string; threadTs: string },
  options: ProactiveOptions = {},
): Promise<ProactiveResult> {
  const continued = { ...options, capped: false };
  const user = await getUser(userId);
  if (!user?.slackDmChannelId || user.slackDmChannelId !== thread.channelId) return deliverProactive(userId, prompt, continued);
  const attributes = { ...continued.attributes, ...(await proactiveAccess(userId, thread.channelId, continued.attributes)) };
  await agentRuntime().sendToSlack(thread, prompt, proactiveAuth(userId, user.slackId, thread, { ...continued, attributes }));
  return { ok: true };
}

export async function openProactiveThread(channel: string, run: ProactiveRun, content: string, runId: string | null = null) {
  const title = run.titleSource ? await proactiveTitle(run.titleSource, run.titleInOwnLanguage) : await proactiveTitle(content, true);
  return startThread(channel, title, run.key, runId);
}

export async function runThread(runId: string): Promise<string | null> {
  const [row] = await db
    .select({ threadTs: proactiveThreads.threadTs })
    .from(proactiveThreads)
    .where(eq(proactiveThreads.runId, runId))
    .limit(1);
  return row?.threadTs ?? null;
}

export async function registerRunThread(channel: string, threadTs: string, run: ProactiveRun, runId: string): Promise<void> {
  await db
    .insert(proactiveThreads)
    .values({ channelId: channel, threadTs, titled: true, threadKey: run.key, runId, lastPostedAt: sql`timezone('UTC'::text, now())` })
    .onConflictDoNothing();
}

export async function discardProactiveThread(channel: string, threadTs: string): Promise<void> {
  const result = await deleteMessage(channel, threadTs);
  if (!result.ok) log.error(`Proactive: failed to delete the empty thread ${threadTs} in ${channel}: ${result.error}`);
  await db.delete(proactiveThreads).where(and(eq(proactiveThreads.channelId, channel), eq(proactiveThreads.threadTs, threadTs)));
}

export async function touchProactiveThread(channel: string, threadTs: string): Promise<void> {
  await db
    .update(proactiveThreads)
    .set({ lastPostedAt: sql`timezone('UTC'::text, now())` })
    .where(and(eq(proactiveThreads.channelId, channel), eq(proactiveThreads.threadTs, threadTs)));
}

export async function isUntitledProactiveThread(channelId: string, threadTs: string): Promise<boolean> {
  const [row] = await db
    .select({ titled: proactiveThreads.titled, channelId: proactiveThreads.channelId })
    .from(proactiveThreads)
    .where(eq(proactiveThreads.threadTs, threadTs))
    .limit(1);
  return !!row && row.channelId === channelId && !row.titled;
}

export async function markProactiveThreadTitled(threadTs: string): Promise<void> {
  await db.update(proactiveThreads).set({ titled: true }).where(eq(proactiveThreads.threadTs, threadTs));
}
