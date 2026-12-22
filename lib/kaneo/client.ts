import { config } from "../config.ts";
import { logger } from "../log.ts";

const log = logger("Kaneo.Client");
const MAX_LIMIT_WAIT_SECONDS = 65;
const LIMIT_RETRIES = 3;
const PAGE_SIZE = 100;
export const MAX_LISTED_TASKS = 200;

export type KResult<T> = { ok: true; value: T } | { ok: false; error: string; status?: number };

export const KANEO_PRIORITIES = ["no-priority", "low", "medium", "high", "urgent"] as const;
export type KaneoPriority = (typeof KANEO_PRIORITIES)[number];

export interface KaneoWorkspace {
  id: string;
  name: string;
  slug: string;
}

export interface KaneoProject {
  id: string;
  workspaceId: string;
  slug: string;
  name: string;
}

export interface KaneoMember {
  id: string;
  name: string;
  email: string;
}

export interface KaneoColumn {
  id: string;
  name: string;
  slug: string;
  position: number;
  isFinal: boolean;
}

export interface KaneoLabel {
  id: string;
  name: string;
  taskId: string | null;
}

export interface KaneoTask {
  id: string;
  projectId: string;
  number: number | null;
  title: string;
  description: string | null;
  status: string;
  priority: string;
  dueDate: string | null;
  createdAt: string;
  userId: string | null;
  assigneeName?: string | null;
}

export interface KaneoActivity {
  type: string;
  createdAt: string;
  eventData?: { newStatus?: string } | null;
}

export interface KaneoComment {
  id: string;
  userId: string;
  content: string;
  createdAt: string;
  user: { name: string } | null;
}

export interface KaneoNotification {
  id: string;
  type: string;
  resourceId: string | null;
  resourceType: string | null;
  eventData: unknown;
  createdAt: string;
}

export interface KaneoSearchHit {
  type: string;
  title: string;
  projectId?: string;
  taskNumber?: number;
  status?: string;
}

interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  waitForLimit?: boolean;
}

const sleep = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

async function request<T>(method: string, path: string, options: RequestOptions = {}, attempt = 0): Promise<KResult<T>> {
  const key = config.kaneoApiKey;
  if (!key) return { ok: false, error: "brak KANEO_API_KEY" };
  const url = new URL(`${config.kaneoUrl}/api${path}`);
  for (const [name, value] of Object.entries(options.query ?? {})) if (value !== undefined) url.searchParams.set(name, String(value));
  try {
    const response = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${key}`, ...(options.body ? { "content-type": "application/json" } : {}) },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 429) {
      const wait = Number(response.headers.get("retry-after")) || MAX_LIMIT_WAIT_SECONDS;
      if (options.waitForLimit && attempt < LIMIT_RETRIES && wait <= MAX_LIMIT_WAIT_SECONDS) {
        await response.body?.cancel();
        await sleep(wait);
        return request(method, path, options, attempt + 1);
      }
      return { ok: false, status: 429, error: `limit zapytań do Kaneo, spróbuj ponownie za ${wait} s` };
    }
    const body = (await response.json().catch(() => null)) as { message?: string } | null;
    if (response.ok) return { ok: true, value: body as T };
    if (response.status !== 404) log.warn(`Kaneo.Client: HTTP ${response.status} for ${method} ${path}: ${body?.message ?? ""}`);
    return { ok: false, status: response.status, error: body?.message ?? `HTTP ${response.status}` };
  } catch (error) {
    log.warn(`Kaneo.Client: transport error: ${(error as Error).message}`);
    return { ok: false, error: (error as Error).message };
  }
}

const id = encodeURIComponent;

export const whoAmI = () => request<{ id: string; name: string }>("GET", "/user/me");

export const listNotifications = () => request<KaneoNotification[]>("GET", "/notification");

export const listWorkspaces = () => request<KaneoWorkspace[]>("GET", "/workspace");

export const listProjects = (workspaceId: string) => request<KaneoProject[]>("GET", "/project", { query: { workspaceId } });

export const projectMembers = (workspaceId: string, projectId?: string) =>
  request<KaneoMember[]>("GET", `/workspace/${id(workspaceId)}/members`, { query: { projectId } });

export const listColumns = (projectId: string, waitForLimit = false) =>
  request<KaneoColumn[]>("GET", `/column/${id(projectId)}`, { waitForLimit });

export const workspaceLabels = (workspaceId: string) => request<KaneoLabel[]>("GET", `/label/workspace/${id(workspaceId)}`);

export const taskLabels = (taskId: string) => request<KaneoLabel[]>("GET", `/label/task/${id(taskId)}`);

export const addLabel = (labelId: string, taskId: string) => request<unknown>("PUT", `/label/${id(labelId)}/task`, { body: { taskId } });

export async function getTask(ticketId: string, projectId: string): Promise<KResult<KaneoTask | null>> {
  const result = await request<KaneoTask>("GET", `/task/by-ticket-id/${id(ticketId)}`, { query: { projectId } });
  if (!result.ok) return result.status === 404 ? { ok: true, value: null } : result;
  return { ok: true, value: result.value.projectId === projectId ? result.value : null };
}

export async function getTaskById(taskId: string, projectId: string): Promise<KResult<KaneoTask | null>> {
  const result = await request<KaneoTask>("GET", `/task/${id(taskId)}`);
  if (!result.ok) return result.status === 404 ? { ok: true, value: null } : result;
  return { ok: true, value: result.value.projectId === projectId ? result.value : null };
}

interface Board {
  data: { columns: { tasks: KaneoTask[] }[]; plannedTasks: KaneoTask[]; archivedTasks: KaneoTask[] };
  pagination: { totalPages: number };
}

export async function listTasks(projectId: string, limit: number, status?: string): Promise<KResult<KaneoTask[]>> {
  const wanted = Math.min(Math.max(limit, 1), MAX_LISTED_TASKS);
  const tasks: KaneoTask[] = [];
  for (let page = 1; tasks.length < wanted; page++) {
    const result = await request<Board>("GET", `/task/tasks/${id(projectId)}`, {
      query: { status, page, limit: PAGE_SIZE, sortBy: "number", sortOrder: "desc" },
    });
    if (!result.ok) return result;
    const { data, pagination } = result.value;
    const archived = status === "archived" ? data.archivedTasks : [];
    const found = [...data.columns.flatMap((column) => column.tasks), ...data.plannedTasks, ...archived];
    tasks.push(...found.sort((a, b) => (b.number ?? 0) - (a.number ?? 0)));
    if (page >= pagination.totalPages) break;
  }
  return { ok: true, value: tasks.slice(0, wanted) };
}

export async function lastMovedTasks(projectId: string, status: string, limit: number): Promise<KResult<KaneoTask[]>> {
  const result = await request<Board>("GET", `/task/tasks/${id(projectId)}`, {
    query: { status, limit, sortBy: "position", sortOrder: "desc" },
    waitForLimit: true,
  });
  return result.ok ? { ok: true, value: result.value.data.columns.flatMap((column) => column.tasks) } : result;
}

export const taskActivity = (taskId: string, limit: number, waitForLimit = false) =>
  request<KaneoActivity[]>("GET", `/activity/${id(taskId)}`, { query: { limit }, waitForLimit });

export const taskComments = (taskId: string) => request<KaneoComment[]>("GET", `/comment/${id(taskId)}`);

export const addComment = (taskId: string, content: string) => request<unknown>("POST", `/comment/${id(taskId)}`, { body: { content } });

export async function searchTasks(workspaceId: string, projectId: string, term: string, limit: number): Promise<KResult<KaneoSearchHit[]>> {
  const result = await request<{ results: KaneoSearchHit[] }>("GET", "/search", {
    query: { q: term, type: "tasks", workspaceId, projectId, limit },
  });
  return result.ok ? { ok: true, value: result.value.results.filter((hit) => hit.type === "task" && hit.projectId === projectId) } : result;
}

export interface NewTask {
  title: string;
  description: string;
  status: string;
  priority: string;
  dueDate?: string;
  userId?: string;
}

export const createTask = (projectId: string, task: NewTask) => request<KaneoTask>("POST", `/task/${id(projectId)}`, { body: task });

export const TASK_FIELD_PATHS = {
  title: "title",
  description: "description",
  status: "status",
  priority: "priority",
  userId: "assignee",
  dueDate: "due-date",
} as const;

export const setTaskField = (taskId: string, field: keyof typeof TASK_FIELD_PATHS, value: string) =>
  request<KaneoTask>("PUT", `/task/${TASK_FIELD_PATHS[field]}/${id(taskId)}`, { body: { [field]: value } });
