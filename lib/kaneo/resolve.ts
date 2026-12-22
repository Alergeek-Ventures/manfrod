import type { KaneoColumn, KaneoLabel, KaneoMember, KaneoPriority, KResult } from "./client.ts";
import { zonedToUtc } from "../time.ts";

export interface TaskFields {
  title?: string;
  description?: string;
  priority?: KaneoPriority;
  assignee?: string;
  state?: string;
  labels?: string[];
  dueDate?: string;
}

export interface TaskContext {
  columns: KaneoColumn[];
  members: KaneoMember[];
  labels: KaneoLabel[];
}

export interface ResolvedFields {
  values: { title?: string; description?: string; priority?: string; userId?: string; status?: string; dueDate?: string };
  labels: { id: string; name: string }[];
}

export const VIRTUAL_STATES: Record<string, string> = { planned: "Planned", archived: "Archived" };

const normalize = (value: string) => value.trim().toLowerCase();

const unknown = (kind: string, wanted: string, available: string[]) => ({
  ok: false as const,
  error: `Nieznany ${kind} "${wanted}". Dostępne: ${available.join(", ") || "brak"}`,
});

export function resolveState(columns: KaneoColumn[], wanted: string): KResult<string> {
  const target = normalize(wanted);
  const column = columns.find((candidate) => normalize(candidate.name) === target || normalize(candidate.slug) === target);
  if (column) return { ok: true, value: column.slug };
  if (target in VIRTUAL_STATES) return { ok: true, value: target };
  return unknown("status", wanted, [...columns.map((candidate) => candidate.name), ...Object.values(VIRTUAL_STATES)]);
}

export function resolveTaskFields(context: TaskContext, fields: TaskFields, requesterEmail: string | null): KResult<ResolvedFields> {
  const { title, description, priority } = fields;
  const values: ResolvedFields["values"] = {
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(fields.dueDate !== undefined ? { dueDate: zonedToUtc(fields.dueDate, "00:00").toISOString() } : {}),
  };
  if (fields.assignee) {
    const target = normalize(normalize(fields.assignee) === "me" && requesterEmail ? requesterEmail : fields.assignee);
    const member = context.members.find((candidate) => normalize(candidate.name) === target || normalize(candidate.email) === target);
    if (!member)
      return unknown(
        "użytkownik",
        fields.assignee,
        context.members.map((candidate) => candidate.name),
      );
    values.userId = member.id;
  }
  if (fields.state) {
    const state = resolveState(context.columns, fields.state);
    if (!state.ok) return state;
    values.status = state.value;
  }
  const definitions = context.labels.filter((label) => label.taskId === null);
  const labels: ResolvedFields["labels"] = [];
  for (const wanted of fields.labels ?? []) {
    const label = definitions.find((candidate) => normalize(candidate.name) === normalize(wanted));
    if (!label)
      return unknown(
        "label",
        wanted,
        definitions.map((candidate) => candidate.name),
      );
    labels.push({ id: label.id, name: label.name });
  }
  return { ok: true, value: { values, labels } };
}
