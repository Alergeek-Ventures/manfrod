import { defineSlackRenderer, slackContinuationToken, type SlackEventContext } from "eve/channels/slack";
import { channelLanguage, type LanguageCode } from "../agent-settings.ts";
import { planTitle, threadTitle } from "../agent/titles.ts";
import { logger } from "../log.ts";
import { persistAssistantMessage } from "../agent/assistant-message.ts";
import { isBackgroundKind, proactiveRun, TASK_KIND, toolCtx, turnThread, type ProactiveRun, type ToolCtx } from "../agent/context.ts";
import { isUntitledProactiveThread, markProactiveThreadTitled, openProactiveThread, touchProactiveThread } from "../proactive.ts";
import { claimProactivePost } from "../proactive-limits.ts";
import { post, setTitle, type SlackBody } from "./api.ts";
import { feedbackBlock, feedbackChunk } from "./feedback.ts";
import { fromMarkdown, toBlocks } from "./mrkdwn.ts";
import { lastUserContent } from "./routing.ts";
import { TtlMap, shared } from "./state.ts";
import { ensureStream, getStream, type Recipient } from "./stream.ts";

const log = logger("Slack.ActivityHandler");
const PROVISIONAL_PLAN_TITLES: Record<LanguageCode, string> = {
  pl: "Pracuję nad tym",
  en: "Working on it",
  de: "Ich arbeite daran",
  uk: "Працюю над цим",
  es: "Estoy en ello",
  fr: "Je m'en occupe",
};
const MARKDOWN_BLOCK_LIMIT = 11_900;
const DETAILS_LIMIT = 120;
const NO_REPLY_TOOL = "no-reply";

const titled = shared("titledThreads", () => new TtlMap<string, true>(24 * 60 * 60 * 1000));
const plannedTurns = shared("plannedTurns", () => new TtlMap<string, true>(60 * 60 * 1000));
const taskTitles = shared("planTaskTitles", () => new TtlMap<string, string>(60 * 60 * 1000));

interface Where {
  channel: string;
  threadTs: string | null;
  tool: ToolCtx;
}

function where(channel: SlackEventContext, ctx: Parameters<typeof toolCtx>[0]): Where | null {
  const tool = toolCtx(ctx);
  const thread = turnThread(tool, channel.state);
  if (!thread.channel) return null;
  return { channel: thread.channel, threadTs: thread.threadTs, tool };
}

const isNoReply = (action: object) => "toolName" in action && action.toolName === NO_REPLY_TOOL;

function streaming(where: Where | null): boolean {
  if (!where?.threadTs) return false;
  const stream = getStream(where.channel, where.threadTs);
  return stream !== undefined && !stream.closed;
}

const humanize = (name: string) => {
  const spaced = name.replaceAll(/[_-]/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1).toLowerCase();
};

function argsPreview(input: unknown): string | null {
  if (!input || typeof input !== "object" || Object.keys(input).length === 0) return null;
  const parts = Object.entries(input as Record<string, unknown>).flatMap(([key, value]) => {
    if (typeof value === "string") return [`${key}: ${value.slice(0, 60)}`];
    if (typeof value === "number" || typeof value === "boolean") return [`${key}: ${value}`];
    return [];
  });
  return parts.join(", ").slice(0, DETAILS_LIMIT) || null;
}

function resultSummary(output: unknown): string | null {
  const text = typeof output === "string" ? output : JSON.stringify(output ?? "");
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  if (lines.length === 0) return null;
  const first = lines[0].slice(0, DETAILS_LIMIT);
  return lines.length === 1 ? first : `${first} (+${lines.length - 1} lin.)`;
}

function recipient(where: Where, channel: SlackEventContext): Recipient | null | "unsupported" {
  if (where.channel.startsWith("D")) return null;
  const userId = where.tool.msgCtx.slackUserId ?? channel.state.triggeringUserId ?? null;
  if (!userId || userId.startsWith("system:")) return "unsupported";
  return { userId, teamId: channel.state.teamId ?? null };
}

function streamFor(where: Where, channel: SlackEventContext) {
  if (!where.threadTs) return null;
  const existing = getStream(where.channel, where.threadTs);
  if (existing && !existing.closed) return existing;
  if (where.tool.kind === "skill_channel" || where.tool.kind === TASK_KIND) return null;
  const target = recipient(where, channel);
  if (target === "unsupported") return null;
  const own = turnThread(where.tool);
  if (where.tool.kind === "slack" && (own.channel !== where.channel || own.threadTs !== where.threadTs))
    log.warn(`Slack ActivityHandler stream thread differs from the turn's auth thread in ${where.channel}, cards will not stream`);
  return ensureStream(where.channel, where.threadTs, target);
}

async function postReply(where: Where, content: string, withFeedback: boolean): Promise<void> {
  const error = await tryPostReply(where, content, withFeedback);
  if (error) throw new Error(`chat.postMessage failed: ${error}`);
}

async function tryPostReply(where: Where, content: string, withFeedback: boolean): Promise<string | null> {
  const { text, blocks } = toBlocks(content);
  const body: SlackBody = { channel: where.channel, text };
  if (where.threadTs) body.thread_ts = where.threadTs;
  const bodyBlocks = blocks ?? (content.length <= MARKDOWN_BLOCK_LIMIT ? [{ type: "markdown", text: content }] : null);
  if (bodyBlocks) {
    body.blocks = withFeedback
      ? [...bodyBlocks, feedbackBlock(where.tool.sessionKey, (await channelLanguage(where.channel)).code)]
      : bodyBlocks;
  }
  const result = await post("chat.postMessage", body);
  return result.ok ? null : result.error;
}

async function titleThreads(where: Where, content: string) {
  if (!where.threadTs) return;
  const threadTs = where.threadTs;
  let pending: Promise<string> | null = null;
  const title = () => (pending ??= threadTitle(content));
  if (await isUntitledProactiveThread(where.channel, threadTs)) {
    await markProactiveThreadTitled(threadTs);
    void title().then(async (text) => {
      const result = await post("chat.update", { channel: where.channel, ts: threadTs, text });
      if (!result.ok) log.error(`Slack ActivityHandler failed to update thread title in ${where.channel}: ${result.error}`);
    });
  }
  const key = `${where.channel}:${threadTs}`;
  if (where.channel.startsWith("D") && !titled.has(key)) {
    titled.set(key, true);
    void title().then(async (text) => {
      const result = await setTitle(where.channel, threadTs, text);
      if (!result.ok) log.warn(`Slack ActivityHandler failed to set thread title in ${where.channel}: ${result.error}`);
    });
  }
}

async function deliverFinal(where: Where, rawContent: string) {
  const content = rawContent.trim() === "" ? "👍" : rawContent;
  const skill = isBackgroundKind(where.tool.kind);
  const stream = where.threadTs ? getStream(where.channel, where.threadTs) : undefined;

  if (where.tool.kind === "skill_channel") {
    await stream?.abort();
    await post("chat.postMessage", { channel: where.channel, text: fromMarkdown(content) });
    return;
  }

  let delivered = false;
  if (stream && !stream.closed) {
    const feedback = skill ? [] : [feedbackChunk(where.tool.sessionKey, (await channelLanguage(where.channel)).code)];
    delivered = (await stream.finish(content, feedback)) === "ok";
  }
  if (!delivered) {
    if (skill) {
      const body: SlackBody = { channel: where.channel, text: fromMarkdown(content) };
      if (where.threadTs) body.thread_ts = where.threadTs;
      await post("chat.postMessage", body);
    } else {
      await postReply(where, content, true);
    }
  }
  await titleThreads(where, content);
}

async function postProactive(where: Where, threadTs: string, content: string): Promise<boolean> {
  const at: Where = { ...where, threadTs, tool: { ...where.tool, sessionKey: `${where.channel}:${threadTs}` } };
  const error = isBackgroundKind(where.tool.kind)
    ? await post("chat.postMessage", { channel: where.channel, thread_ts: threadTs, text: fromMarkdown(content) }).then((result) =>
        result.ok ? null : result.error,
      )
    : await tryPostReply(at, content, true);
  if (error) log.error(`Slack ActivityHandler failed to post a ${where.tool.kind} message in ${where.channel}: ${error}`);
  return error === null;
}

async function deliverProactiveReply(where: Where, channel: SlackEventContext, run: ProactiveRun, content: string) {
  if (content.trim() === "") return;
  if (!(await claimProactivePost({ channelId: where.channel, key: run.key, kind: where.tool.kind }))) return;
  if (where.threadTs && (await postProactive(where, where.threadTs, content))) {
    await touchProactiveThread(where.channel, where.threadTs);
    await titleThreads(where, content);
    return;
  }
  const opened = await openProactiveThread(where.channel, run, content);
  if (!opened.ok) {
    log.error(`Slack ActivityHandler failed to open a ${where.tool.kind} thread in ${where.channel}: ${opened.error}`);
    return;
  }
  channel.state.threadTs = opened.threadTs;
  channel.continuation?.alias(slackContinuationToken(where.channel, opened.threadTs));
  if (!(await postProactive(where, opened.threadTs, content))) return;
  if (!where.tool.sessionKey) await persistAssistantMessage(where.tool, `${where.channel}:${opened.threadTs}`, content);
  await titleThreads({ ...where, threadTs: opened.threadTs }, content);
}

export const manfrodRenderer = defineSlackRenderer({
  received() {},
  events: {
    async "turn.started"(_event, channel, ctx, next) {
      if (proactiveRun(ctx)) return;
      const at = where(channel, ctx);
      if (!at?.threadTs || streaming(at)) return;
      if (await isUntitledProactiveThread(at.channel, at.threadTs)) return;
      await next();
    },

    async "step.started"(_event, channel, ctx, next) {
      if (!proactiveRun(ctx) && !streaming(where(channel, ctx))) await next();
    },

    async "reasoning.appended"(_event, channel, ctx, next) {
      if (!proactiveRun(ctx) && !streaming(where(channel, ctx))) await next();
    },

    async "reasoning.completed"(_event, channel, ctx, next) {
      if (!proactiveRun(ctx) && !streaming(where(channel, ctx))) await next();
    },

    async "action.partial"(_event, channel, ctx, next) {
      if (!proactiveRun(ctx) && !streaming(where(channel, ctx))) await next();
    },

    async "message.appended"(event, channel, ctx, next) {
      const at = where(channel, ctx);
      if (!at || at.tool.kind === TASK_KIND || proactiveRun(ctx)) return;
      const stream = at.tool.kind === "skill_channel" ? null : streamFor(at, channel);
      if (stream) stream.text(event.messageDelta);
      else await next();
    },

    async "actions.requested"(event, channel, ctx, next) {
      const at = where(channel, ctx);
      const actions = event.actions.filter((action) => !isNoReply(action));
      if (!at || actions.length === 0 || proactiveRun(ctx)) return;
      const stream = streamFor(at, channel);
      if (!stream) {
        await next({ ...event, actions });
        return;
      }
      const language = channelLanguage(at.channel);
      void language.then(({ code }) => {
        if (!stream.closed) stream.planDefault(PROVISIONAL_PLAN_TITLES[code]);
      });
      for (const action of actions) {
        const name = "toolName" in action ? action.toolName : action.kind;
        const label = event.presentation?.[action.callId]?.label?.trim();
        const title = label || humanize(name);
        taskTitles.set(action.callId, title);
        stream.task({
          id: action.callId,
          title,
          status: "in_progress",
          details: label ? null : argsPreview("input" in action ? action.input : null),
        });
      }
      const turnKey = `${ctx.session.id}:${event.turnId}`;
      if (!plannedTurns.has(turnKey) && at.tool.sessionKey) {
        plannedTurns.set(turnKey, true);
        const request = lastUserContent(at.tool.sessionKey);
        if (request) {
          void language
            .then(({ name }) => planTitle(request, name))
            .then((title) => {
              if (title && !stream.closed) stream.plan(title);
            });
        }
      }
    },

    async "action.result"(event, channel, ctx, next) {
      if (proactiveRun(ctx)) return;
      const at = where(channel, ctx);
      const result = event.result;
      if (!at?.threadTs || !streaming(at)) {
        if (!isNoReply(result)) await next();
        return;
      }
      if (isNoReply(result)) return;
      const stream = getStream(at.channel, at.threadTs);
      if (!stream) return;
      const isError = "isError" in result && result.isError === true;
      const title = taskTitles.get(result.callId) ?? humanize("toolName" in result ? result.toolName : result.kind);
      taskTitles.delete(result.callId);
      const label = event.presentation?.[result.callId]?.label?.trim();
      stream.task({
        id: result.callId,
        title,
        status: isError ? "error" : "complete",
        output: label && label !== title && !isError ? label : resultSummary("output" in result ? result.output : null),
      });
    },

    async "message.completed"(event, channel, ctx, next) {
      const at = where(channel, ctx);
      const run = proactiveRun(ctx);
      if (event.finishReason === "tool-calls") {
        if (!run && !streaming(at)) await next();
        return;
      }
      if (!at) return;
      if (at.tool.kind === TASK_KIND) {
        log.info(`Slack ActivityHandler kept the final reply of task ${at.tool.taskId ?? "?"} out of Slack`);
        return;
      }
      if (run)
        await deliverProactiveReply(at, channel, run, event.message ?? "").catch((error) =>
          log.error(`Slack ActivityHandler failed to deliver a ${at.tool.kind} reply in ${at.channel}: ${(error as Error).message}`, error),
        );
      else await deliverFinal(at, event.message ?? "");
    },

    async "turn.completed"(_event, channel, ctx, next) {
      const at = where(channel, ctx);
      if (at?.threadTs) await getStream(at.channel, at.threadTs)?.discard();
      await next();
    },

    async "turn.failed"(event, channel, ctx, next) {
      const at = where(channel, ctx);
      if (at?.threadTs) await getStream(at.channel, at.threadTs)?.abort();
      if (proactiveRun(ctx)) {
        log.warn(
          `Slack ActivityHandler kept a failed ${at?.tool.kind ?? "proactive"} run out of ${at?.channel ?? "Slack"}: ${event.message}`,
        );
        return;
      }
      await next();
    },

    "session.waiting"() {},
  },
});
