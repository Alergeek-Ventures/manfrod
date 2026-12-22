import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";
import { callUserMcpTool, listUserMcpTools } from "../../lib/mcp/tools.ts";
import { channelAudience } from "../../lib/memory/access.ts";
import type { LinearMode } from "../../lib/linear/index.ts";
import { channelLinearScope, LINEAR_TOOL_ACCESS, linearToolNames, type LinearToolName } from "../../lib/linear/scope.ts";
import {
  commentIssue,
  createIssue,
  getCycles,
  getIssue,
  listIssues,
  listProjects,
  searchIssues,
  updateIssue,
} from "../../lib/linear/calls.ts";
import { channelKaneoScope, KANEO_TOOL_ACCESS, KANEO_TOOL_NAMES, type KaneoToolName } from "../../lib/kaneo/scope.ts";
import { ANSWERED_BY_REPLY, isAnsweredTask, isKaneoReply } from "../../lib/kaneo/reply-guard.ts";
import { KANEO_TOOLS, kaneoDescription, kaneoInputSchema, kaneoProjectForPerson } from "../lib/kaneo.ts";
import { linearProjectForPerson, linearRequester } from "../lib/linear.ts";
import { toolCtx } from "../../lib/agent/context.ts";
import { runGuarded } from "../../lib/rehearsal/guard.ts";
import { startsWork, startWork, withoutWatchFields, withWatchFields } from "../lib/av-sessions.ts";
import { dynamicToolSet } from "../lib/dynamic-tools.ts";

const issueFields = {
  description: z.string().optional().describe("Markdown description"),
  priority: z.number().int().min(0).max(4).optional().describe("0 none, 1 urgent, 2 high, 3 medium, 4 low"),
  assignee: z.string().optional().describe('Linear member name or email, or "me" for the person asking'),
  state: z.string().optional().describe('Workflow state name, e.g. "Todo", "In Progress", "Done"'),
  labels: z.array(z.string()).optional().describe("Label names"),
  project: z.string().optional().describe("Linear project name"),
  parent: z.string().optional().describe("Parent issue identifier, e.g. ENG-120, to make this a sub-issue"),
  dueDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe("Due date, YYYY-MM-DD"),
  estimate: z.number().int().min(0).optional().describe("Estimate in the team's points scale"),
  cycle: z.string().optional().describe('Cycle number, or "current" / "next"'),
};

const listIssuesFields = {
  limit: z.number().int().min(1).max(250).optional().describe("Max issues to return (default 25, up to 250)"),
  state: z.string().optional().describe('Only issues in this workflow state, e.g. "Merged"'),
};
const projectChannel = z.string().describe("The Slack channel of the project whose Linear team to use, e.g. #doublepass");
const identifierField = z.string().describe("Issue identifier, e.g. ENG-123");

const createIssueFields = { title: z.string().describe("Issue title"), ...issueFields };
const updateIssueFields = { identifier: identifierField, title: z.string().optional().describe("New title"), ...issueFields };
const commentIssueFields = { identifier: identifierField, body: z.string().describe("Markdown comment body") };

const READ_ONLY_KEY_NOTE =
  "This project's Linear is connected with a read-only API key, so creating, updating and commenting don't work yet. Someone in the project has to run /manfrod connect in the project's channel and connect the Linear app; writing works right after that.";
const DM_READ_NOTE = "In a direct message, name the project's channel.";
const DM_WRITE_NOTE =
  "Name the project's channel. Works when that project's Linear is connected through the Linear app; with a read-only API key it returns the setup step (/manfrod connect) instead.";

type LinearInput = Record<string, any>;

interface LinearSpec {
  summary: (where: string) => string;
  fields: z.ZodRawShape;
  run: (projectId: string, input: LinearInput, userId: string) => Promise<string>;
}

const LINEAR_TOOLS: Record<LinearToolName, LinearSpec> = {
  "linear-list-issues": {
    summary: (where) =>
      `Lists issues of ${where}, most recently updated first, each with its state and when it entered that state. Pass state to get only issues in one state, e.g. everything in Merged.`,
    fields: listIssuesFields,
    run: (projectId, { limit, state }) => listIssues(projectId, limit, state),
  },
  "linear-get-issue": {
    summary: (where) => `Gets a single Linear issue of ${where} by its identifier (e.g. "ENG-123").`,
    fields: { identifier: identifierField },
    run: (projectId, { identifier }) => getIssue(projectId, identifier),
  },
  "linear-search-issues": {
    summary: (where) => `Full-text searches the issues of ${where}.`,
    fields: { term: z.string().describe("Search term"), limit: z.number().int().optional().describe("Max results to return (default 25)") },
    run: (projectId, { term, limit }) => searchIssues(projectId, term, limit),
  },
  "linear-list-projects": {
    summary: () => "Lists Linear projects owned by this project's connected team.",
    fields: {},
    run: (projectId) => listProjects(projectId),
  },
  "linear-list-cycles": {
    summary: () => "Lists recent cycles for this project's connected Linear team.",
    fields: { limit: z.number().int().optional().describe("Max cycles to return (default 10)") },
    run: (projectId, { limit }) => getCycles(projectId, limit),
  },
  "linear-create-issue": {
    summary: (where) =>
      `Creates an issue in ${where}. Confirm the title and details with the user first unless they were explicit. Returns the new issue's identifier and URL.`,
    fields: createIssueFields,
    run: async (projectId, { channel: _channel, ...fields }, userId) =>
      createIssue(projectId, fields as z.infer<z.ZodObject<typeof createIssueFields>>, await linearRequester(userId)),
  },
  "linear-update-issue": {
    summary: (where) =>
      `Updates an issue in ${where}: title, description, priority, assignee, state, project, parent, due date, estimate or cycle. Labels are added, not replaced.`,
    fields: updateIssueFields,
    run: async (projectId, { channel: _channel, identifier, ...fields }, userId) =>
      updateIssue(projectId, identifier, fields, await linearRequester(userId)),
  },
  "linear-comment-issue": {
    summary: (where) => `Adds a comment to an issue in ${where}.`,
    fields: commentIssueFields,
    run: async (projectId, { identifier, body }, userId) => commentIssue(projectId, identifier, body, await linearRequester(userId)),
  },
};

function linearDescription(name: LinearToolName, dm: boolean, mode: LinearMode | null): string {
  const spec = LINEAR_TOOLS[name];
  const where = dm ? "the Linear team of the project whose channel you name" : "this project's connected Linear team";
  const writeNote = dm ? DM_WRITE_NOTE : mode === "key" ? `${READ_ONLY_KEY_NOTE} Until then this returns that setup step.` : "";
  const readNote = [dm ? DM_READ_NOTE : "", mode === "key" ? READ_ONLY_KEY_NOTE : ""].filter(Boolean).join(" ");
  const note = LINEAR_TOOL_ACCESS[name].write ? writeNote : readNote;
  const summary = spec.summary(where);
  return note ? `${summary} ${note}` : summary;
}

function linearInputSchema(name: LinearToolName, dm: boolean) {
  const { fields } = LINEAR_TOOLS[name];
  return dm ? z.object({ channel: projectChannel, ...fields }) : z.object(fields);
}

interface TrackerCall {
  kind: string;
  userId: string;
  sessionKey: string | null;
  projectId: string | null;
  kaneoTicket?: string | null;
}

function runLinearTool(name: LinearToolName, input: LinearInput, { kind, userId, sessionKey, projectId }: TrackerCall) {
  const spec = LINEAR_TOOLS[name];
  const use = { toolName: name, userId, sessionKey, ...(LINEAR_TOOL_ACCESS[name].write ? { keepPlaceholders: true } : {}) };
  return runGuarded(kind, use, input, async (resolved) => {
    if (projectId) return spec.run(projectId, resolved, userId);
    const found = await linearProjectForPerson(resolved.channel ?? "", userId);
    return found.ok ? spec.run(found.projectId, resolved, userId) : found.message;
  });
}

function linearTools(
  names: LinearToolName[],
  projectId: string | null,
  mode: LinearMode | null,
  kind: string,
  userId: string,
  sessionKey: string | null,
) {
  const dm = projectId === null;
  const tools: Record<string, any> = {};
  for (const name of names) {
    tools[name] = defineTool({
      description: linearDescription(name, dm, mode),
      inputSchema: linearInputSchema(name, dm),
      execute: (input: LinearInput) => runLinearTool(name, input, { kind, userId, sessionKey, projectId }),
    });
  }
  return tools;
}

function runKaneoTool(
  name: KaneoToolName,
  input: Record<string, any>,
  { kind, userId, sessionKey, projectId, kaneoTicket = null }: TrackerCall,
) {
  if (name === "kaneo-comment-task" && isAnsweredTask(kaneoTicket, input.identifier)) return Promise.resolve(ANSWERED_BY_REPLY);
  const use = { toolName: name, userId, sessionKey, ...(KANEO_TOOL_ACCESS[name].write ? { keepPlaceholders: true } : {}) };
  return runGuarded(kind, use, input, async (resolved) => {
    if (projectId) return KANEO_TOOLS[name].run(projectId, resolved, userId);
    const found = await kaneoProjectForPerson(resolved.channel ?? "", userId);
    return found.ok ? KANEO_TOOLS[name].run(found.projectId, resolved, userId) : found.message;
  });
}

function kaneoTools(projectId: string | null, kind: string, userId: string, sessionKey: string | null, kaneoTicket: string | null) {
  const dm = projectId === null;
  const tools: Record<string, any> = {};
  for (const name of KANEO_TOOL_NAMES) {
    tools[name] = defineTool({
      description: kaneoDescription(name, dm),
      inputSchema: kaneoInputSchema(name, dm),
      execute: (input: Record<string, any>) => runKaneoTool(name, input, { kind, userId, sessionKey, projectId, kaneoTicket }),
    });
  }
  return tools;
}

export default defineDynamic({
  events: {
    "turn.started": async (_event, ctx) => {
      const tool = toolCtx(ctx);
      const { userId, msgCtx, sessionKey, kind, kaneoTicket } = tool;

      const mcp = await dynamicToolSet("MCP", async () => {
        const tools: Record<string, any> = {};
        if (!userId || isKaneoReply(kind)) return tools;
        for (const remote of await listUserMcpTools(userId, await channelAudience(msgCtx.channel))) {
          const toolName = remote.name;
          const providerId = remote.providerId;
          const remoteName = remote.remoteName;
          const destinationHost = remote.host;
          if (startsWork(providerId, remoteName)) {
            tools[toolName] = defineTool({
              deferred: true,
              ...(withWatchFields(remote.description, remote.inputSchema) as { description: string; inputSchema: any }),
              execute: (input: unknown, runtime) =>
                runGuarded(kind, { toolName, userId, sessionKey, destinationHost }, withoutWatchFields(input), (resolved) =>
                  startWork(remoteName, input, resolved, tool, runtime),
                ),
            });
            continue;
          }
          tools[toolName] = defineTool({
            deferred: true,
            description: remote.description,
            inputSchema: remote.inputSchema as any,
            execute: (input: unknown) =>
              runGuarded(kind, { toolName, userId, sessionKey, destinationHost }, input, (resolved) =>
                callUserMcpTool(userId, providerId, remoteName, resolved),
              ),
          });
        }
        return tools;
      });

      const linear = await dynamicToolSet("Linear", async () => {
        const scope = await channelLinearScope(msgCtx.channel);
        const names = linearToolNames(scope);
        if (scope.kind === "project") return linearTools(names, scope.projectId, scope.mode, kind, userId, sessionKey);
        return linearTools(names, null, null, kind, userId, sessionKey);
      });

      const kaneo = await dynamicToolSet("Kaneo", async () => {
        const scope = await channelKaneoScope(msgCtx.channel);
        if (!scope || scope.kind === "none") return {};
        return kaneoTools(scope.kind === "project" ? scope.projectId : null, kind, userId, sessionKey, kaneoTicket);
      });

      const entries = { ...mcp, ...linear, ...kaneo };
      return Object.keys(entries).length > 0 ? entries : null;
    },
  },
});
