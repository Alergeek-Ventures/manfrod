import { z } from "zod";
import { commentTask, createTask, getTask, listTasks, searchTasks, updateTask } from "../../lib/kaneo/calls.ts";
import { KANEO_PRIORITIES, MAX_LISTED_TASKS } from "../../lib/kaneo/client.ts";
import { getConnection } from "../../lib/kaneo/index.ts";
import type { KaneoToolName } from "../../lib/kaneo/scope.ts";
import { linearRequester } from "./linear.ts";
import { trackerProjectForPerson } from "./tracker-access.ts";

const identifier = z.string().describe("Task identifier, e.g. KAN-12");
const taskFields = {
  description: z.string().optional().describe("Markdown description"),
  priority: z.enum(KANEO_PRIORITIES).optional(),
  assignee: z.string().optional().describe('Kaneo member name or email, or "me" for the person asking'),
  state: z.string().optional().describe('Board column name, e.g. "To Do", "In Progress", "Done"; also "Planned" or "Archived"'),
  labels: z.array(z.string()).optional().describe("Names of labels that already exist in the workspace"),
  dueDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe("Due date, YYYY-MM-DD"),
};
const createFields = { title: z.string().min(1).describe("Task title"), ...taskFields };
const updateFields = { title: z.string().min(1).optional().describe("New title"), ...taskFields };

interface KaneoSpec {
  summary: (where: string) => string;
  fields: z.ZodRawShape;
  run: (projectId: string, input: Record<string, any>, userId: string) => Promise<string>;
}

export const KANEO_TOOLS: Record<KaneoToolName, KaneoSpec> = {
  "kaneo-list-tasks": {
    summary: (where) =>
      `Lists tasks of ${where}, newest first, each with its status and assignee. Pass state to get only one board column.`,
    fields: {
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_LISTED_TASKS)
        .optional()
        .describe(`Max tasks to return (default 25, up to ${MAX_LISTED_TASKS})`),
      state: z.string().optional().describe('Only tasks in this board column, e.g. "In Progress"'),
    },
    run: (projectId, { limit, state }) => listTasks(projectId, limit, state),
  },
  "kaneo-get-task": {
    summary: (where) =>
      `Gets one task of ${where} by its identifier (e.g. "KAN-12"): description, status and when it entered it, priority, due date, labels and latest comments.`,
    fields: { identifier },
    run: (projectId, input) => getTask(projectId, input.identifier),
  },
  "kaneo-search-tasks": {
    summary: (where) => `Searches titles and descriptions of the tasks of ${where}.`,
    fields: {
      term: z.string().min(1).describe("Search term"),
      limit: z.number().int().min(1).max(100).optional().describe("Max results to return (default 25)"),
    },
    run: (projectId, { term, limit }) => searchTasks(projectId, term, limit),
  },
  "kaneo-create-task": {
    summary: (where) =>
      `Creates a task in ${where}. Confirm the title and details with the user first unless they were explicit. The description notes who asked for it. Returns the new task's identifier and URL.`,
    fields: createFields,
    run: async (projectId, { channel: _channel, ...fields }, userId) =>
      createTask(projectId, fields as z.infer<z.ZodObject<typeof createFields>>, await linearRequester(userId)),
  },
  "kaneo-update-task": {
    summary: (where) =>
      `Updates a task in ${where}: title, description, priority, assignee, state or due date. A description replaces the old one; labels are added, not replaced.`,
    fields: { identifier, ...updateFields },
    run: async (projectId, { channel: _channel, identifier: ticket, ...fields }, userId) =>
      updateTask(projectId, ticket, fields, await linearRequester(userId)),
  },
  "kaneo-comment-task": {
    summary: (where) => `Adds a comment to a task in ${where}. The comment notes who asked for it.`,
    fields: { identifier, body: z.string().min(1).describe("Markdown comment body") },
    run: async (projectId, input, userId) => commentTask(projectId, input.identifier, input.body, await linearRequester(userId)),
  },
};

const projectChannel = z.string().describe("The Slack channel of the project whose Kaneo project to use, e.g. #doublepass");

export function kaneoDescription(name: KaneoToolName, dm: boolean): string {
  const where = dm ? "the Kaneo project connected to the project whose channel you name" : "this project's connected Kaneo project";
  return KANEO_TOOLS[name].summary(where);
}

export function kaneoInputSchema(name: KaneoToolName, dm: boolean) {
  const { fields } = KANEO_TOOLS[name];
  return dm ? z.object({ channel: projectChannel, ...fields }) : z.object(fields);
}

export const kaneoProjectForPerson = (channel: string, userId: string | null | undefined) =>
  trackerProjectForPerson("Kaneo", async (projectId) => Boolean(await getConnection(projectId)), channel, userId);
