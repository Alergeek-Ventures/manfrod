import { config } from "../config.ts";
import { logger } from "../log.ts";
import { listNotifications, type KaneoNotification, projectMembers, taskComments } from "./client.ts";
import { dispatchTask, type KaneoEvent, knownEventIds, recordEvent, stuckBatches, waitingTasks } from "./events.ts";
import { failBatch } from "./reply.ts";

const log = logger("Kaneo.Sync");
const CATCH_UP_HOURS = 24;
const WEBHOOK_MINUTES = 2;
const STUCK_MINUTES = 30;
const APP_EMAIL_DOMAIN = "@apps.kaneo.invalid";

const EVENT_OF_TYPE: Record<string, KaneoEvent["event"]> = {
  task_mention: "task.mentioned",
  task_comment: "task.commented",
  task_created: "task.assigned",
  task_assignee_changed: "task.assigned",
};

async function missedEvent(notification: KaneoNotification): Promise<KaneoEvent | null> {
  const data = (notification.eventData ?? {}) as Record<string, unknown>;
  const { actorId, commentId, projectId, workspaceId } = data;
  if (typeof actorId !== "string" || typeof projectId !== "string" || typeof workspaceId !== "string") return null;
  const taskId = notification.resourceId!;
  const members = await projectMembers(workspaceId, projectId);
  const actor = members.ok ? members.value.find((member) => member.id === actorId) : undefined;
  if (!actor || actor.email.endsWith(APP_EMAIL_DOMAIN)) return null;
  let comment: KaneoEvent["comment"] = null;
  if (typeof commentId === "string") {
    const comments = await taskComments(taskId);
    const found = comments.ok ? comments.value.find((candidate) => candidate.id === commentId) : undefined;
    if (!found) return null;
    comment = { id: found.id, content: found.content };
  }
  return {
    id: notification.id,
    event: EVENT_OF_TYPE[notification.type],
    createdAt: notification.createdAt,
    workspaceId,
    projectId,
    taskId,
    actor: { id: actor.id, name: actor.name },
    comment,
  };
}

export async function catchUp(now = new Date()): Promise<number> {
  const listed = await listNotifications();
  if (!listed.ok) {
    log.warn(`Kaneo.Sync: notifications could not be read: ${listed.error}`);
    return 0;
  }
  const since = now.getTime() - CATCH_UP_HOURS * 3_600_000;
  const until = now.getTime() - WEBHOOK_MINUTES * 60_000;
  const candidates = listed.value.filter((notification) => {
    const at = new Date(notification.createdAt).getTime();
    return (
      notification.type in EVENT_OF_TYPE && notification.resourceType === "task" && notification.resourceId && at >= since && at <= until
    );
  });
  const known = await knownEventIds(candidates.map((notification) => notification.id));
  let recorded = 0;
  for (const notification of candidates) {
    if (known.has(notification.id)) continue;
    const event = await missedEvent(notification);
    if (!event || !(await recordEvent(event))) continue;
    await dispatchTask(event.taskId);
    recorded += 1;
  }
  return recorded;
}

export async function syncKaneo(now = new Date()): Promise<{ caughtUp: number; redispatched: number; failed: number }> {
  if (!config.kaneoApiKey) return { caughtUp: 0, redispatched: 0, failed: 0 };
  const stuck = await stuckBatches(STUCK_MINUTES, now);
  for (const batchId of stuck)
    await failBatch(batchId, "stuck").catch((error: Error) => log.error(`Kaneo.Sync: ${batchId}: ${error.message}`));
  const waiting = await waitingTasks(WEBHOOK_MINUTES, now);
  for (const taskId of waiting) await dispatchTask(taskId);
  return { caughtUp: await catchUp(now), redispatched: waiting.length, failed: stuck.length };
}
