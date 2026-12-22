import { randomUUID } from "node:crypto";
import { getUser } from "../accounts.ts";
import type { AvSessionWatch, User } from "../db/schema.ts";
import { agentRuntime } from "../inngest/runtime.ts";
import { logger } from "../log.ts";
import { AV_CLOUD, getProviderForUser } from "../mcp/index.ts";
import { channelAudience, readOnlyAccess } from "../memory/access.ts";
import { keyedThread, proactiveAuth, runThread } from "../proactive.ts";
import { routineText } from "../routines.ts";
import { isChannelMember } from "../slack/membership.ts";
import { isKicked } from "../slack/thread-permission.ts";
import { readAnswer, readStatus, type ReadResult } from "./client.ts";
import { advanceWatch, closeWatch, getWatch, scheduleWatch } from "./index.ts";
import { checkDelay, judge, type WakeReason } from "./pace.ts";

const log = logger("AvSessions");
const ROUTINE = "av-cloud-session";
export const AV_SESSION_KIND = "av_session";
const ANSWER_CHARS = 12_000;

const SECTIONS: Record<WakeReason, string> = {
  answered: "Answered",
  not_started: "Not started",
  stalled: "Stalled",
  quiet: "Quiet",
  expired: "Expired",
  unreadable: "Unreadable",
};

export function wakePrompt(
  watch: Pick<AvSessionWatch, "sessionId" | "title" | "goal" | "mode">,
  reason: WakeReason,
  close: boolean,
  reading: ReadResult,
  answer: string | null,
): string {
  const heading = reason === "answered" ? (close ? "Answered once" : "Answered, still following") : SECTIONS[reason];
  const status = reading.ok
    ? [reading.value.status, reading.value.outcome && `last outcome: ${reading.value.outcome}`, reading.value.error]
        .filter(Boolean)
        .join(", ")
    : `could not be read (${reading.text})`;
  return routineText(ROUTINE, "Update", {
    session: `${watch.title ? `"${watch.title}" ` : ""}(${watch.sessionId})`,
    goal: watch.goal,
    status,
    event: routineText(ROUTINE, heading, { session_id: watch.sessionId }),
    boundary: randomUUID(),
    answer: answer ? (answer.length > ANSWER_CHARS ? `${answer.slice(0, ANSWER_CHARS)}…` : answer) : "(no answer could be read)",
  });
}

async function mayStillPost(watch: AvSessionWatch, person: User): Promise<boolean> {
  if (watch.channelId.startsWith("D")) return watch.channelId === person.slackDmChannelId;
  if (watch.threadTs && (await isKicked(watch.channelId, watch.threadTs))) return false;
  const provider = await getProviderForUser(watch.userId, AV_CLOUD);
  if (provider && !provider.availability.includes(await channelAudience(watch.channelId))) return false;
  return isChannelMember(watch.channelId, person.slackId);
}

async function wake(watch: AvSessionWatch, person: User, prompt: string): Promise<void> {
  const key = `av-session:${watch.id}`;
  const { channelId } = watch;
  const threadTs = watch.threadTs ?? (watch.runId ? await runThread(watch.runId) : null) ?? (await keyedThread(channelId, key));
  const access = await readOnlyAccess(watch.userId, channelId);
  await agentRuntime().sendToSlack(
    threadTs ? { channelId, threadTs } : { channelId },
    prompt,
    proactiveAuth(
      watch.userId,
      person.slackId,
      { channelId, threadTs },
      {
        kind: AV_SESSION_KIND,
        key,
        capped: false,
        titleSource: watch.title ?? watch.goal,
        attributes: { ...access, avSessionLimit: watch.limitAt.toISOString() },
      },
    ),
  );
}

export async function runWatchCheck(watchId: string, check: number): Promise<void> {
  const watch = await getWatch(watchId);
  if (!watch || watch.status !== "active" || watch.checks !== check) return;
  const person = await getUser(watch.userId);
  if (!person || !(await mayStillPost(watch, person))) {
    await closeWatch(watch, "no_access");
    log.info(`AvSessions: stopped following ${watch.sessionId}: no access to ${watch.channelId}`);
    return;
  }
  const reading = await readStatus(watch.userId, watch.sessionId);
  const now = Date.now();
  const { wake: reason, close, state } = judge(watch, reading, now);
  if (reason) {
    const answer = reading.ok ? await readAnswer(watch.userId, watch.sessionId) : null;
    await wake(watch, person, wakePrompt(watch, reason, close, reading, answer));
    log.info(`AvSessions: ${watch.sessionId} ${reason} after ${watch.checks + 1} check(s)${close ? ", no longer followed" : ""}`);
  }
  if (close) {
    await closeWatch(watch, reason ?? "closed");
    return;
  }
  const nextCheckAt = new Date(Math.min(now + checkDelay(now - state.movedAt.getTime()), Math.max(watch.expiresAt.getTime(), now)));
  const title = reading.ok ? (reading.value.title ?? watch.title) : watch.title;
  const next = await advanceWatch(watch, { ...state, title, nextCheckAt });
  if (next) await scheduleWatch(next);
}
