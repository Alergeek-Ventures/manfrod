import { defineSlackRenderer, slackContinuationToken, type SlackEventContext } from "eve/channels/slack";
import { channelLanguage, type LanguageCode } from "../agent-settings.ts";
import { planTitle, threadTitle } from "../agent/titles.ts";
import { logger } from "../log.ts";
import { recordProactiveReply } from "../agent/assistant-message.ts";
import {
  isBackgroundKind,
  proactiveRun,
  runIdOf,
  TASK_KIND,
  toolCtx,
  turnThread,
  type ProactiveRun,
  type ToolCtx,
} from "../agent/context.ts";
import { clearActiveAuthor, setActiveAuthor } from "../agent/turns.ts";
import {
  discardProactiveThread,
  isUntitledProactiveThread,
  markProactiveThreadTitled,
  openProactiveThread,
  runThread,
  touchProactiveThread,
} from "../proactive.ts";
import { hidesProgressDetails } from "../tasks/job-privacy.ts";
import { bindRunRecords } from "../proactive-bindings.ts";
import { claimProactivePost, releaseProactivePost } from "../proactive-limits.ts";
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
const PLAIN_TEXT_LIMIT = 39_000;

type RendererState = SlackEventContext["state"] & { proactiveTurn?: boolean };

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
  if (!isBackgroundKind(where.tool.kind)) {
    const at: Where = { ...where, threadTs, tool: { ...where.tool, sessionKey: `${where.channel}:${threadTs}` } };
    const error = await tryPostReply(at, content, true);
    if (error === null) return true;
    log.warn(`Slack ActivityHandler could not post a ${where.tool.kind} reply in ${where.channel} (${error}), retrying as plain text`);
  }
  const text = fromMarkdown(content);
  const result = await post("chat.postMessage", {
    channel: where.channel,
    thread_ts: threadTs,
    text: text.length > PLAIN_TEXT_LIMIT ? `${text.slice(0, PLAIN_TEXT_LIMIT - 1)}…` : text,
  });
  if (!result.ok) log.error(`Slack ActivityHandler failed to post a ${where.tool.kind} reply in ${where.channel}: ${result.error}`);
  return result.ok;
}

function adoptThread(channel: SlackEventContext, at: Where, threadTs: string) {
  if (channel.state.threadTs === threadTs) return;
  channel.state.threadTs = threadTs;
  channel.continuation?.alias(slackContinuationToken(at.channel, threadTs));
  setActiveAuthor(`${at.channel}:${threadTs}`, at.tool.userId, true);
}

async function adoptRunThread(channel: SlackEventContext, ctx: Parameters<typeof runIdOf>[0], at: Where | null) {
  const run = proactiveRun(ctx);
  if (!at || at.threadTs || !run) return;
  const runId = runIdOf(ctx);
  const threadTs = await runThread(runId);
  if (!threadTs) return;
  adoptThread(channel, at, threadTs);
  await bindRunRecords(runId, run.key, at.channel, threadTs);
}

async function finishProactiveReply(at: Where & { threadTs: string }, run: ProactiveRun, runId: string, content: string) {
  await bindRunRecords(runId, run.key, at.channel, at.threadTs);
  await touchProactiveThread(at.channel, at.threadTs);
  await recordProactiveReply(at.tool, `${at.channel}:${at.threadTs}`, content);
  await titleThreads(at, content);
}

async function deliverProactiveReply(
  where: Where,
  channel: SlackEventContext,
  ctx: Parameters<typeof runIdOf>[0],
  run: ProactiveRun,
  content: string,
) {
  if (content.trim() === "") return;
  const runId = runIdOf(ctx);
  const claim = run.capped ? await claimProactivePost({ channelId: where.channel, key: run.key, kind: where.tool.kind, runId }) : null;
  if (run.capped && !claim) return;
  const existing = where.threadTs ?? (await runThread(runId));
  if (existing && (await postProactive(where, existing, content))) {
    adoptThread(channel, where, existing);
    await finishProactiveReply({ ...where, threadTs: existing }, run, runId, content);
    return;
  }
  const opened = await openProactiveThread(where.channel, run, content, runId);
  if (!opened.ok) {
    await releaseProactivePost(claim);
    log.error(`Slack ActivityHandler failed to open a ${where.tool.kind} thread in ${where.channel}: ${opened.error}`);
    return;
  }
  if (!(await postProactive(where, opened.threadTs, content))) {
    await discardProactiveThread(where.channel, opened.threadTs);
    await releaseProactivePost(claim);
    log.error(`Slack ActivityHandler dropped a ${where.tool.kind} reply in ${where.channel} and removed its empty thread`);
    return;
  }
  adoptThread(channel, where, opened.threadTs);
  await finishProactiveReply({ ...where, threadTs: opened.threadTs }, run, runId, content);
}

function releaseProactiveAuthor(at: Where | null, ctx: Parameters<typeof proactiveRun>[0]) {
  if (at?.threadTs && !at.tool.sessionKey && proactiveRun(ctx)) clearActiveAuthor(`${at.channel}:${at.threadTs}`);
}

export const manfrodRenderer = defineSlackRenderer({
  received() {},
  events: {
    async "turn.started"(_event, channel, ctx, next) {
      const proactive = proactiveRun(ctx) !== null;
      (channel.state as RendererState).proactiveTurn = proactive;
      if (proactive) return;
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
        const hidden = hidesProgressDetails(name);
        const label = hidden ? null : event.presentation?.[action.callId]?.label?.trim();
        const title = label || humanize(name);
        taskTitles.set(action.callId, title);
        stream.task({
          id: action.callId,
          title,
          status: "in_progress",
          details: label || hidden ? null : argsPreview("input" in action ? action.input : null),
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
      if (proactiveRun(ctx)) {
        await adoptRunThread(channel, ctx, where(channel, ctx));
        return;
      }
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
      const name = "toolName" in result ? result.toolName : result.kind;
      const title = taskTitles.get(result.callId) ?? humanize(name);
      taskTitles.delete(result.callId);
      const label = event.presentation?.[result.callId]?.label?.trim();
      const output = label && label !== title && !isError ? label : resultSummary("output" in result ? result.output : null);
      stream.task({
        id: result.callId,
        title,
        status: isError ? "error" : "complete",
        output: hidesProgressDetails(name) ? null : output,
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
      if (at.tool.kind === TASK_KIND && !run) {
        log.info(`Slack ActivityHandler kept the final reply of task ${at.tool.taskId ?? "?"} out of Slack`);
        return;
      }
      if (run)
        await deliverProactiveReply(at, channel, ctx, run, event.message ?? "").catch((error) =>
          log.error(`Slack ActivityHandler failed to deliver a ${at.tool.kind} reply in ${at.channel}: ${(error as Error).message}`, error),
        );
      else await deliverFinal(at, event.message ?? "");
    },

    async "turn.completed"(_event, channel, ctx, next) {
      if (proactiveRun(ctx)) await adoptRunThread(channel, ctx, where(channel, ctx));
      const at = where(channel, ctx);
      if (at?.threadTs) await getStream(at.channel, at.threadTs)?.discard();
      releaseProactiveAuthor(at, ctx);
      await next();
    },

    async "turn.failed"(event, channel, ctx, next) {
      const at = where(channel, ctx);
      if (at?.threadTs) await getStream(at.channel, at.threadTs)?.abort();
      releaseProactiveAuthor(at, ctx);
      if (proactiveRun(ctx)) {
        log.warn(
          `Slack ActivityHandler kept a failed ${at?.tool.kind ?? "proactive"} run out of ${at?.channel ?? "Slack"}: ${event.message}`,
        );
        return;
      }
      await next();
    },

    async "session.failed"(_event, channel, next) {
      if ((channel.state as RendererState).proactiveTurn) {
        log.warn(`Slack ActivityHandler kept a failed session of a run Manfrod started out of ${channel.state.channelId ?? "Slack"}`);
        return;
      }
      await next();
    },

    "session.waiting"() {},
  },
});
