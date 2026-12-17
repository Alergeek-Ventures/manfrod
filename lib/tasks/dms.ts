import { and, desc, eq, gte, isNull } from "drizzle-orm";
import { isSystemUser } from "../accounts.ts";
import { formatLocal } from "../time.ts";
import { db, tables } from "../db/index.ts";
import type { SentDm, User } from "../db/schema.ts";
import { isEnabled } from "../nudges/store.ts";
import { channelHistory, deactivatedSlackIds, listFullThread, post, type SlackBody } from "../slack/api.ts";

const { sentDms, users } = tables;

export const DM_COOLDOWN_MINUTES = 120;

export async function dmRefusal(recipient: User, taskId: string | null): Promise<string | null> {
  if (isSystemUser(recipient) || recipient.banned) return `${recipient.name ?? recipient.id} can't receive messages from you.`;
  if ((await deactivatedSlackIds()).has(recipient.slackId)) return `${recipient.name ?? recipient.id}'s Slack account is deactivated.`;
  if (!(await isEnabled(recipient.id, "requests")))
    return `${recipient.name ?? recipient.id} turned off messages sent on other people's behalf (set-proactive-preferences "requests"). Ask in a shared channel instead.`;
  const since = new Date(Date.now() - DM_COOLDOWN_MINUTES * 60_000);
  const [recent] = await db
    .select({ at: sentDms.insertedAt })
    .from(sentDms)
    .where(
      and(
        eq(sentDms.recipientUserId, recipient.id),
        taskId ? eq(sentDms.taskId, taskId) : isNull(sentDms.taskId),
        gte(sentDms.insertedAt, since),
      ),
    )
    .limit(1);
  if (recent)
    return `You already wrote to ${recipient.name ?? recipient.id} about this less than ${DM_COOLDOWN_MINUTES} minutes ago; give them time.`;
  return null;
}

export async function sendDm(input: {
  recipient: User;
  senderUserId: string | null;
  taskId: string | null;
  text: string;
  origin?: { channelId: string; threadTs: string } | null;
}): Promise<{ ok: true; ts: string } | { ok: false; error: string }> {
  const result = await post("chat.postMessage", { channel: input.recipient.slackDmChannelId, text: input.text });
  if (!result.ok) return { ok: false, error: result.error };
  const ts = result.body.ts as string;
  await db.insert(sentDms).values({
    taskId: input.taskId,
    senderUserId: input.senderUserId,
    recipientUserId: input.recipient.id,
    channelId: input.recipient.slackDmChannelId,
    messageTs: ts,
    text: input.text,
    originChannelId: input.origin?.channelId ?? null,
    originThreadTs: input.origin?.threadTs ?? null,
  });
  return { ok: true, ts };
}

export async function taskDms(taskId: string): Promise<SentDm[]> {
  return db.select().from(sentDms).where(eq(sentDms.taskId, taskId)).orderBy(desc(sentDms.insertedAt)).limit(30);
}

const ATTACHMENT_REPLY_CHARS = 250;

function attachmentNames(message: SlackBody): string[] {
  if (!Array.isArray(message.files)) return [];
  return message.files.map((file: SlackBody) => String(file?.name ?? file?.title ?? file?.mimetype ?? "file")).filter(Boolean);
}

async function assistantSummaryAfter(
  channelId: string,
  message: SlackBody,
  slackUserId: string,
  existing: SlackBody[],
): Promise<string | null> {
  const candidates =
    message.thread_ts && message.thread_ts !== message.ts
      ? existing
      : ((await listFullThread(channelId, String(message.ts), 5)) ?? existing);
  const reply = candidates
    .filter((entry) => entry.user !== slackUserId && Number(entry.ts) > Number(message.ts) && String(entry.text ?? "").trim() !== "")
    .sort((a, b) => Number(a.ts) - Number(b.ts))[0];
  return reply ? clip(String(reply.text).trim(), ATTACHMENT_REPLY_CHARS) : null;
}

export async function repliesSince(dm: SentDm, slackUserId: string): Promise<string[]> {
  const later = (await channelHistory(dm.channelId, dm.messageTs, 50)) ?? [];
  const thread = (await listFullThread(dm.channelId, dm.messageTs, 50)) ?? [];
  const combined = [...later, ...thread];
  const seen = new Set<string>();
  const userReplies = combined
    .filter((message) => message.user === slackUserId && Number(message.ts) > Number(dm.messageTs))
    .filter((message) => !seen.has(message.ts) && seen.add(message.ts))
    .sort((a, b) => Number(a.ts) - Number(b.ts));
  return Promise.all(
    userReplies.map(async (message) => {
      const text = String(message.text ?? "").trim();
      const files = attachmentNames(message);
      if (files.length === 0) return text;
      const base = [text, `[attachments: ${files.join(", ")}]`].filter(Boolean).join(" ");
      const summary = await assistantSummaryAfter(dm.channelId, message, slackUserId, combined);
      return summary ? `${base} (your reply in that DM: "${summary}")` : base;
    }),
  );
}

const THREAD_DM_LOOKBACK_DAYS = 7;
const THREAD_DM_LIMIT = 20;
const RECEIVED_DM_LOOKBACK_DAYS = 3;
const RECEIVED_DM_LIMIT = 5;
const DM_TEXT_CHARS = 200;
const REPLY_CHARS = 400;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export async function threadDmsPrompt(sessionKey: string | null): Promise<string> {
  if (!sessionKey) return "";
  const [channelId, threadTs] = sessionKey.split(":");
  if (!channelId || !threadTs) return "";
  const since = new Date(Date.now() - THREAD_DM_LOOKBACK_DAYS * 86_400_000);
  const rows = (
    await db
      .select({ dm: sentDms, name: users.name, slackId: users.slackId })
      .from(sentDms)
      .innerJoin(users, eq(users.id, sentDms.recipientUserId))
      .where(
        and(
          eq(sentDms.originChannelId, channelId),
          eq(sentDms.originThreadTs, threadTs),
          isNull(sentDms.taskId),
          gte(sentDms.insertedAt, since),
        ),
      )
      .orderBy(desc(sentDms.insertedAt))
      .limit(THREAD_DM_LIMIT)
  ).reverse();
  if (rows.length === 0) return "";
  const lines = await Promise.all(
    rows.map(async ({ dm, name, slackId }) => {
      const replies = await repliesSince(dm, slackId);
      const answer =
        replies.length > 0 ? `replied: ${replies.map((reply) => `"${clip(reply, REPLY_CHARS)}"`).join(" / ")}` : "no reply yet";
      return `- ${name ?? slackId} <@${slackId}>, ${formatLocal(dm.insertedAt)}, you wrote: "${clip(dm.text, DM_TEXT_CHARS)}" — ${answer}`;
    }),
  );
  return `[Direct messages you sent from this thread in the last ${THREAD_DM_LOOKBACK_DAYS} days, with their replies]
${lines.join("\n")}
Use these replies: never ask someone again for what they already answered, and write down what the work here needs.`;
}

export async function receivedDmsPrompt(channelId: string | null, currentThreadTs: string | null = null): Promise<string> {
  if (!channelId?.startsWith("D")) return "";
  const since = new Date(Date.now() - RECEIVED_DM_LOOKBACK_DAYS * 86_400_000);
  const rows = (
    await db
      .select({ dm: sentDms, senderName: users.name })
      .from(sentDms)
      .leftJoin(users, eq(users.id, sentDms.senderUserId))
      .where(and(eq(sentDms.channelId, channelId), isNull(sentDms.taskId), gte(sentDms.insertedAt, since)))
      .orderBy(desc(sentDms.insertedAt))
      .limit(RECEIVED_DM_LIMIT)
  )
    .filter(({ dm }) => !(currentThreadTs && dm.originChannelId === channelId && dm.originThreadTs === currentThreadTs))
    .reverse();
  if (rows.length === 0) return "";
  const lines = rows.map(({ dm, senderName }) => {
    const by = senderName ? ` (on behalf of ${senderName})` : "";
    return `- ${formatLocal(dm.insertedAt)}${by}: "${clip(dm.text, DM_TEXT_CHARS)}"`;
  });
  return `[Direct messages you recently sent to this person]
${lines.join("\n")}
If their message or attachment answers one of these, treat it as the reply to that message.`;
}
