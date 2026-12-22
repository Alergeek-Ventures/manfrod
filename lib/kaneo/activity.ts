import type { ActivityIssue } from "../linear/client.ts";
import { logger } from "../log.ts";
import * as client from "./client.ts";
import type { KaneoActivity, KaneoColumn, KaneoTask } from "./client.ts";
import { type KaneoConnection, taskUrlBase, ticketId } from "./index.ts";

const log = logger("Kaneo.Activity");
const TASKS_PER_COLUMN = 10;
const HISTORY_ENTRIES = 20;

function describe(connection: KaneoConnection, column: KaneoColumn, task: KaneoTask, history: KaneoActivity[]): ActivityIssue {
  const latest = (entries: KaneoActivity[]) =>
    entries
      .map((entry) => entry.createdAt)
      .sort()
      .at(-1);
  const finished = latest(history.filter((entry) => entry.type === "status_changed" && entry.eventData?.newStatus === column.slug));
  const identifier = ticketId(connection, task.number);
  return {
    identifier,
    title: task.title,
    state: { name: column.name },
    assignee: task.assigneeName ? { name: task.assigneeName } : null,
    url: `${taskUrlBase(connection)}/${identifier}`,
    updatedAt: latest(history) ?? task.createdAt,
    completedAt: column.isFinal ? (finished ?? task.createdAt) : null,
  };
}

export async function recentTasks(connection: KaneoConnection, since: Date): Promise<ActivityIssue[] | null> {
  const columns = await client.listColumns(connection.kaneoProjectId, true);
  if (!columns.ok) return null;
  const recent: ActivityIssue[] = [];
  for (const column of columns.value) {
    const tasks = await client.lastMovedTasks(connection.kaneoProjectId, column.slug, TASKS_PER_COLUMN);
    if (!tasks.ok) {
      log.warn(`Kaneo.Activity: could not read ${column.name} of ${connection.kaneoProjectName}: ${tasks.error}`);
      return null;
    }
    const described = await Promise.all(
      tasks.value.map(async (task) => {
        const history = await client.taskActivity(task.id, HISTORY_ENTRIES, true);
        return history.ok ? describe(connection, column, task, history.value) : null;
      }),
    );
    recent.push(...described.filter((task) => task !== null));
  }
  return recent.filter((task) => new Date(task.updatedAt) >= since).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
