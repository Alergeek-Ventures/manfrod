import { randomUUID } from "node:crypto";
import { channelLanguage, languageSettings } from "../agent-settings.ts";
import { agentRuntime } from "../inngest/runtime.ts";
import { logger } from "../log.ts";
import { readOnlyAccess } from "../memory/access.ts";
import { userAuth } from "../proactive.ts";
import { transcriptFrom } from "../rehearsal/judge.ts";
import { routineText } from "../routines.ts";
import { audienceFor, type Refusal } from "./audience.ts";
import { taskForReply } from "./calls.ts";
import { addComment, taskComments, whoAmI } from "./client.ts";
import { type EventBatch, finishBatch, getBatch, type KaneoEvent, saveSession } from "./events.ts";
import { KANEO_REPLY_KIND, KANEO_REPLY_TOOLS } from "./reply-guard.ts";
import { commentFor, readable } from "./text.ts";

const log = logger("Kaneo.Reply");
const ROUTINE = "kaneo-reply";
const GONE = new Set([403, 404]);

type Notice = Exclude<Refusal, "no_actor"> | "failed";

const NOTICES: Record<Notice, { pl: string; en: string }> = {
  unlinked: {
    pl: "ten projekt nie jest podłączony do Manfroda, więc nie mogę tu pomóc. Wpisz `/manfrod connect` na kanale projektu na Slacku i wybierz „Połącz z Kaneo”.",
    en: "this project is not connected to Manfrod, so I can't help here. Type `/manfrod connect` in the project's Slack channel and choose “Połącz z Kaneo”.",
  },
  unknown_person: {
    pl: "nie wiem, kim jesteś na Slacku, więc nie mogę tu nic zrobić. Napisz do mnie raz w wiadomości prywatnej na Slacku i sprawdź, czy masz tam ten sam e-mail co w Kaneo.",
    en: "I don't know who you are on Slack, so I can't do anything here. Send me one direct message on Slack and check that your e-mail there is the same as in Kaneo.",
  },
  not_in_channel: {
    pl: "pomagam tu tylko osobom z kanału tego projektu na Slacku. Dołącz do niego i oznacz mnie jeszcze raz.",
    en: "I only help people from this project's Slack channel here. Join it and mention me again.",
  },
  failed: {
    pl: "coś poszło nie tak i nie dokończyłem tego. Sprawdź, co już się zmieniło, i oznacz mnie jeszcze raz.",
    en: "something went wrong and I didn't finish this. Check what has already changed and mention me again.",
  },
};

const asksForReply = (batch: EventBatch) => batch.events.some((event) => event.event !== "task.commented");
const latest = (batch: EventBatch) => batch.events[batch.events.length - 1];

async function postComment(batch: EventBatch, text: string): Promise<boolean> {
  const { taskId, actor } = latest(batch);
  const content = commentFor(actor, text);
  const [existing, app] = await Promise.all([taskComments(taskId), whoAmI()]);
  const already =
    existing.ok &&
    app.ok &&
    existing.value.some(
      (comment) => comment.userId === app.value.id && comment.content === content && new Date(comment.createdAt) >= batch.startedAt,
    );
  if (already) return true;
  const result = await addComment(taskId, content);
  if (result.ok) return true;
  if (!GONE.has(result.status ?? 0)) throw new Error(`The comment on ${taskId} was not posted: ${result.error}`);
  log.warn(`Kaneo.Reply: no access to comment on ${taskId}: ${result.error}`);
  return false;
}

async function postNotice(batch: EventBatch, notice: Notice, channelId: string | null): Promise<void> {
  if (!asksForReply(batch)) return;
  const code = channelId ? (await channelLanguage(channelId)).code : (await languageSettings()).internal;
  await postComment(batch, NOTICES[notice][code === "pl" ? "pl" : "en"]);
}

function describeEvent({ event, comment }: KaneoEvent, name: string): string {
  if (event === "task.assigned") return `${name} assigned this task to you.`;
  if (!comment) return `${name} mentioned you in the description of this task.`;
  const what =
    event === "task.mentioned" ? "mentioned you in a comment" : "commented, without mentioning you, on this task assigned to you";
  return `${name} ${what}:\n${readable(comment.content)}`;
}

export const replyInstructions = () => routineText(ROUTINE, "Rules", { tools: [...KANEO_REPLY_TOOLS].join(", ") });

export function replyPrompt(batch: EventBatch, name: string, task: { ticket: string; description: string }): string {
  return routineText(ROUTINE, "Request", {
    person: name,
    ticket: task.ticket,
    events: batch.events.map((event) => describeEvent(event, name)).join("\n\n"),
    task: task.description,
    boundary: randomUUID(),
    ending: routineText(ROUTINE, asksForReply(batch) ? "Asked" : "Overheard", { person: name }),
  });
}

export async function startReply(batchId: string): Promise<string | null> {
  const batch = await getBatch(batchId);
  if (!batch) return null;
  if (batch.sessionId) return batch.sessionId;
  const audience = await audienceFor(latest(batch));
  if (!audience.ok) {
    if (audience.reason !== "no_actor") await postNotice(batch, audience.reason, null);
    await finishBatch(batchId, "skipped", audience.reason);
    log.info(`Kaneo.Reply: skipped ${batchId}: ${audience.reason}`);
    return null;
  }
  const { person, channelId, connection } = audience;
  const task = await taskForReply(connection, latest(batch).taskId);
  if (!task.ok) throw new Error(`The Kaneo task ${latest(batch).taskId} could not be read: ${task.error}`);
  if (!task.value) {
    await finishBatch(batchId, "skipped", "task_gone");
    return null;
  }
  const access = await readOnlyAccess(person.id, channelId);
  const auth = userAuth(person.id, person.slackId, {
    kind: KANEO_REPLY_KIND,
    channelId,
    kaneoTicket: task.value.ticket,
    readableLevels: access.readableLevels,
    writeAccess: access.writeAccess,
  });
  const name = person.name ?? latest(batch).actor?.name ?? "Someone";
  const sessionId = await agentRuntime().startHeadless(`kaneo:${batchId}`, replyPrompt(batch, name, task.value), auth, []);
  await saveSession(batchId, sessionId);
  return sessionId;
}

async function endSession(sessionId: string) {
  await agentRuntime()
    .endSession(sessionId)
    .catch((error: Error) => log.warn(`Kaneo.Reply: could not end ${sessionId}: ${error.message}`));
}

export async function collectReply(batchId: string, sessionId: string): Promise<boolean> {
  const batch = await getBatch(batchId);
  if (!batch) return true;
  const transcript = transcriptFrom(await agentRuntime().sessionEvents(sessionId));
  if (!transcript) return false;
  if (transcript.finished === "failed") {
    await failBatch(batchId, "run_failed");
  } else if (transcript.reply.trim() === "") {
    await finishBatch(batchId, "done", "no_reply");
  } else {
    const posted = await postComment(batch, transcript.reply);
    await finishBatch(batchId, posted ? "done" : "failed", posted ? "replied" : "comment_refused");
  }
  await endSession(sessionId);
  return true;
}

export async function failBatch(batchId: string, outcome: string): Promise<void> {
  const batch = await getBatch(batchId);
  if (!batch) return;
  log.error(`Kaneo.Reply: ${batchId} failed: ${outcome}`);
  const audience = await audienceFor(latest(batch)).catch(() => null);
  await postNotice(batch, "failed", audience?.ok ? audience.channelId : null);
  await finishBatch(batchId, "failed", outcome);
}

export async function giveUp(batchId: string, sessionId: string): Promise<void> {
  await endSession(sessionId);
  await failBatch(batchId, "timed_out");
}
