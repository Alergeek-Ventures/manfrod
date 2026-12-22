import type { Requester } from "../linear/calls.ts";
import { dateIsoInZone, formatLocal } from "../time.ts";
import * as client from "./client.ts";
import type { KaneoActivity, KaneoColumn, KaneoTask, KResult } from "./client.ts";
import { getConnection, type KaneoConnection, taskUrlBase, ticketId } from "./index.ts";
import { readable, withoutSecrets } from "./text.ts";
import { type ResolvedFields, resolveState, resolveTaskFields, type TaskFields, VIRTUAL_STATES } from "./resolve.ts";

const SHOWN_COMMENTS = 10;
const REPLY_COMMENTS = 50;
const HISTORY_LIMIT = 100;

async function withConnection(projectId: string, run: (connection: KaneoConnection) => Promise<string>): Promise<string> {
  const connection = await getConnection(projectId);
  return connection ? run(connection) : "Kaneo nie jest połączone dla tego projektu.";
}

const stateName = (columns: KaneoColumn[], status: string | undefined) =>
  columns.find((column) => column.slug === status)?.name ?? VIRTUAL_STATES[status ?? ""] ?? status ?? "?";

export function statusSince(task: Pick<KaneoTask, "status" | "createdAt">, history: KaneoActivity[]): string | null {
  const changes = history.filter((entry) => entry.type === "status_changed");
  if (changes.length === 0) return history.length < HISTORY_LIMIT ? task.createdAt : null;
  const entered = changes.filter((entry) => entry.eventData?.newStatus === task.status).map((entry) => entry.createdAt);
  return entered.sort().at(-1) ?? null;
}

const taskUrl = (connection: KaneoConnection, number: number | null | undefined) =>
  `${taskUrlBase(connection)}/${ticketId(connection, number)}`;

function formatTask(connection: KaneoConnection, columns: KaneoColumn[], task: KaneoTask, assignee = task.assigneeName): string {
  return `${ticketId(connection, task.number)} [${stateName(columns, task.status)}] ${task.title} (${assignee ?? "unassigned"}) — ${taskUrl(connection, task.number)}`;
}

const via = (requester: Requester | null) => (requester?.name ? `\n\n_Requested by ${requester.name}_` : "");

function findTask(connection: KaneoConnection, identifier: string): Promise<KResult<KaneoTask | null>> {
  const wanted = identifier.trim();
  return client.getTask(/^\d+$/.test(wanted) ? ticketId(connection, Number(wanted)) : wanted, connection.kaneoProjectId);
}

const notFound = (identifier: string) => `Nie znaleziono zadania ${identifier} w projekcie Kaneo podpiętym do tego projektu.`;

export const listTasks = (projectId: string, limit?: number, state?: string) =>
  withConnection(projectId, async (connection) => {
    const columns = await client.listColumns(connection.kaneoProjectId);
    if (!columns.ok) return `Nie udało się pobrać statusów z Kaneo: ${columns.error}`;
    const status = state?.trim() ? resolveState(columns.value, state) : null;
    if (status && !status.ok) return status.error;
    const tasks = await client.listTasks(connection.kaneoProjectId, limit ?? 25, status?.value);
    if (!tasks.ok) return `Nie udało się pobrać zadań z Kaneo: ${tasks.error}`;
    return tasks.value.map((task) => formatTask(connection, columns.value, task)).join("\n") || "Brak zadań.";
  });

async function describeTask(connection: KaneoConnection, task: KaneoTask, shownComments: number): Promise<string> {
  const [columns, history, comments, labels] = await Promise.all([
    client.listColumns(connection.kaneoProjectId),
    client.taskActivity(task.id, HISTORY_LIMIT),
    client.taskComments(task.id),
    client.taskLabels(task.id),
  ]);
  const since = history.ok ? statusSince(task, history.value) : null;
  return [
    formatTask(connection, columns.ok ? columns.value : [], task),
    [
      since ? `In this status since ${formatLocal(new Date(since))}` : "Status date unknown",
      `priority: ${task.priority}`,
      task.dueDate ? `due ${dateIsoInZone(new Date(task.dueDate))}` : "",
      labels.ok && labels.value.length > 0 ? `labels: ${labels.value.map((label) => label.name).join(", ")}` : "",
    ]
      .filter(Boolean)
      .join(" · "),
    withoutSecrets(task.description ?? "") || "(no description)",
    comments.ok
      ? comments.value.length > 0
        ? `Latest comments:\n${comments.value
            .slice(-shownComments)
            .map((comment) => `- ${comment.user?.name ?? "?"}, ${formatLocal(new Date(comment.createdAt))}: ${readable(comment.content)}`)
            .join("\n")}`
        : "No comments."
      : `Comments could not be read: ${comments.error}`,
  ].join("\n");
}

export const getTask = (projectId: string, identifier: string) =>
  withConnection(projectId, async (connection) => {
    const found = await findTask(connection, identifier);
    if (!found.ok) return `Nie udało się pobrać zadania z Kaneo: ${found.error}`;
    return found.value ? describeTask(connection, found.value, SHOWN_COMMENTS) : notFound(identifier);
  });

export async function taskForReply(
  connection: KaneoConnection,
  taskId: string,
): Promise<KResult<{ ticket: string; description: string } | null>> {
  const found = await client.getTaskById(taskId, connection.kaneoProjectId);
  if (!found.ok || !found.value) return found as KResult<null>;
  return {
    ok: true,
    value: { ticket: ticketId(connection, found.value.number), description: await describeTask(connection, found.value, REPLY_COMMENTS) },
  };
}

export const searchTasks = (projectId: string, term: string, limit?: number) =>
  withConnection(projectId, async (connection) => {
    const [hits, columns] = await Promise.all([
      client.searchTasks(connection.workspaceId, connection.kaneoProjectId, term, limit ?? 25),
      client.listColumns(connection.kaneoProjectId),
    ]);
    if (!hits.ok) return `Nie udało się wyszukać w Kaneo: ${hits.error}`;
    return (
      hits.value
        .map(
          (hit) =>
            `${ticketId(connection, hit.taskNumber)} [${stateName(columns.ok ? columns.value : [], hit.status)}] ${hit.title} — ${taskUrl(connection, hit.taskNumber)}`,
        )
        .join("\n") || "Brak zadań."
    );
  });

async function resolveFields(connection: KaneoConnection, fields: TaskFields, requester: Requester | null) {
  const [columns, members, labels] = await Promise.all([
    client.listColumns(connection.kaneoProjectId),
    fields.assignee ? client.projectMembers(connection.workspaceId, connection.kaneoProjectId) : ({ ok: true, value: [] } as const),
    fields.labels?.length ? client.workspaceLabels(connection.workspaceId) : ({ ok: true, value: [] } as const),
  ]);
  for (const loaded of [columns, members, labels])
    if (!loaded.ok) return { ok: false as const, error: `Nie udało się pobrać danych projektu z Kaneo: ${loaded.error}` };
  if (!columns.ok || !members.ok || !labels.ok) return { ok: false as const, error: "Nie udało się pobrać danych projektu z Kaneo." };
  const context = { columns: columns.value, members: [...members.value], labels: [...labels.value] };
  const resolved = resolveTaskFields(context, fields, requester?.email ?? null);
  return resolved.ok ? { ok: true as const, value: { ...resolved.value, columns: context.columns, members: context.members } } : resolved;
}

async function attachLabels(taskId: string, labels: ResolvedFields["labels"]) {
  const added: string[] = [];
  const failed: string[] = [];
  for (const label of labels) {
    const result = await client.addLabel(label.id, taskId);
    if (result.ok) added.push(label.name);
    else failed.push(`label ${label.name}: ${result.error}`);
  }
  return { added, failed };
}

export const createTask = (projectId: string, fields: TaskFields & { title: string }, requester: Requester | null) =>
  withConnection(projectId, async (connection) => {
    const resolved = await resolveFields(connection, fields, requester);
    if (!resolved.ok) return resolved.error;
    const { values, labels, columns, members } = resolved.value;
    const firstColumn = [...columns].sort((a, b) => a.position - b.position).find((column) => !column.isFinal);
    const result = await client.createTask(connection.kaneoProjectId, {
      ...values,
      title: fields.title,
      description: `${fields.description ?? ""}${via(requester)}`.trim(),
      priority: values.priority ?? "no-priority",
      status: values.status ?? firstColumn?.slug ?? "planned",
    });
    if (!result.ok) return `Nie udało się utworzyć zadania w Kaneo: ${result.error}`;
    const { failed } = await attachLabels(result.value.id, labels);
    const assignee = members.find((member) => member.id === result.value.userId)?.name;
    const created = `Utworzono ${formatTask(connection, columns, result.value, assignee)}`;
    return failed.length > 0 ? `${created}\nNie udało się dodać: ${failed.join("; ")}` : created;
  });

type ValueField = keyof ResolvedFields["values"];

function sameValue(task: KaneoTask, field: ValueField, value: string): boolean {
  if (field === "dueDate") return Boolean(task.dueDate) && dateIsoInZone(new Date(task.dueDate!)) === dateIsoInZone(new Date(value));
  return task[field] === value;
}

const FIELD_NAMES: Record<ValueField, string> = {
  title: "title",
  description: "description",
  priority: "priority",
  userId: "assignee",
  status: "state",
  dueDate: "due date",
};

export const updateTask = (projectId: string, identifier: string, fields: TaskFields, requester: Requester | null) =>
  withConnection(projectId, async (connection) => {
    const found = await findTask(connection, identifier);
    if (!found.ok) return `Nie udało się pobrać zadania z Kaneo: ${found.error}`;
    const task = found.value;
    if (!task) return notFound(identifier);
    const resolved = await resolveFields(connection, fields, requester);
    if (!resolved.ok) return resolved.error;
    const { values, labels, columns } = resolved.value;
    const wanted = Object.entries(values) as [ValueField, string][];
    if (wanted.length === 0 && labels.length === 0) return "Nie podano żadnych zmian.";

    const changed: string[] = [];
    const unchanged: string[] = [];
    const failed: string[] = [];
    for (const [field, value] of wanted) {
      if (sameValue(task, field, value)) {
        unchanged.push(FIELD_NAMES[field]);
        continue;
      }
      const result = await client.setTaskField(task.id, field, value);
      if (result.ok) changed.push(FIELD_NAMES[field]);
      else failed.push(`${FIELD_NAMES[field]}: ${result.error}`);
    }
    if (labels.length > 0) {
      const current = await client.taskLabels(task.id);
      const present = new Set(current.ok ? current.value.map((label) => label.name.toLowerCase()) : []);
      const missing = labels.filter((label) => !present.has(label.name.toLowerCase()));
      unchanged.push(...labels.filter((label) => !missing.includes(label)).map((label) => `label ${label.name}`));
      const attached = await attachLabels(task.id, missing);
      changed.push(...attached.added.map((name) => `label ${name}`));
      failed.push(...attached.failed);
    }

    const ticket = ticketId(connection, task.number);
    const already = unchanged.length > 0 ? `${ticket} already had the requested ${unchanged.join(", ")}` : "";
    if (changed.length === 0 && failed.length === 0) return `${already}; nothing changed.`;
    const latest = changed.length > 0 ? await findTask(connection, ticket) : found;
    const shown = formatTask(connection, columns, latest.ok && latest.value ? latest.value : task);
    return [
      changed.length > 0 ? `Zaktualizowano ${shown} (zmieniono: ${changed.join(", ")})` : `Nic nie zmieniono w ${shown}`,
      failed.length > 0 ? `Nie udało się zmienić: ${failed.join("; ")}` : "",
      already,
    ]
      .filter(Boolean)
      .join("\n");
  });

export const commentTask = (projectId: string, identifier: string, body: string, requester: Requester | null) =>
  withConnection(projectId, async (connection) => {
    const found = await findTask(connection, identifier);
    if (!found.ok) return `Nie udało się pobrać zadania z Kaneo: ${found.error}`;
    if (!found.value) return notFound(identifier);
    const result = await client.addComment(found.value.id, `${body}${via(requester)}`);
    return result.ok
      ? `Dodano komentarz do ${ticketId(connection, found.value.number)} — ${taskUrl(connection, found.value.number)}`
      : `Nie udało się dodać komentarza: ${result.error}`;
  });
