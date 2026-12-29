import { logger } from "../log.ts";
import { containsSecret } from "../security/secrets.ts";
import { botIdentity, channelHistory, listFullThread, type SlackBody } from "../slack/api.ts";
import { formatLocal, slackTsToDate } from "../time.ts";

const log = logger("Nudges.History");

const LOOKBACK_DAYS = 8;
const MAX_DM_THREADS = 15;
const THREAD_HEAD = 2;
const THREAD_TAIL = 4;
const DM_CHARS = 500;
const MAX_OWN_POSTS = 5;
const OWN_POST_CHARS = 2000;

type Identity = Awaited<ReturnType<typeof botIdentity>>;

const oldestTs = () => String(Math.floor(Date.now() / 1000) - LOOKBACK_DAYS * 86_400);

const isOwn = (message: SlackBody, identity: Identity) =>
  identity !== null && (message.bot_id === identity.botId || message.user === identity.userId);

function line(message: SlackBody, author: string, limit: number): string | null {
  const text = String(message.text ?? "")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (!text) return null;
  const shown = containsSecret(text) ? "[hidden: looks like a secret]" : text.length > limit ? `${text.slice(0, limit)}…` : text;
  return `[${formatLocal(slackTsToDate(message.ts))}] ${author}: ${shown}`;
}

const threadEnds = (messages: SlackBody[]) =>
  messages.length <= THREAD_HEAD + THREAD_TAIL ? messages : [...messages.slice(0, THREAD_HEAD), ...messages.slice(-THREAD_TAIL)];

export async function recentDmMessages(channelId: string | null): Promise<string> {
  if (!channelId) return "";
  try {
    const [identity, history] = await Promise.all([botIdentity(), channelHistory(channelId, oldestTs())]);
    const lines: string[] = [];
    for (const root of (history ?? []).slice(0, MAX_DM_THREADS).reverse()) {
      const thread = Number(root.reply_count ?? 0) > 0 ? ((await listFullThread(channelId, root.ts)) ?? [root]) : [root];
      for (const message of threadEnds(thread)) {
        const own = isOwn(message, identity) || Boolean(message.bot_id);
        const text = line(message, own ? "you (Manfrod)" : "them", DM_CHARS);
        if (text) lines.push(message.ts === root.ts ? `- ${text}` : `    ${text}`);
      }
    }
    return lines.join("\n");
  } catch (error) {
    log.warn(`Nudges.History: could not read ${channelId}: ${(error as Error).message}`);
    return "";
  }
}

export async function recentOwnPosts(channelId: string): Promise<string> {
  try {
    const [identity, history] = await Promise.all([botIdentity(), channelHistory(channelId, oldestTs())]);
    return (history ?? [])
      .filter((message) => isOwn(message, identity))
      .slice(0, MAX_OWN_POSTS)
      .reverse()
      .flatMap((message) => line(message, "you (Manfrod)", OWN_POST_CHARS) ?? [])
      .map((text) => `- ${text}`)
      .join("\n");
  } catch (error) {
    log.warn(`Nudges.History: could not read ${channelId}: ${(error as Error).message}`);
    return "";
  }
}
