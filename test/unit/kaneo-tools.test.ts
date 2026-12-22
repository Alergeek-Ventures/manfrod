import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.KANEO_API_KEY = "bot-key";
  process.env.KANEO_URL = "https://kaneo.test";
});

const mocks = vi.hoisted(() => ({
  getActiveMapping: vi.fn(),
  getLinear: vi.fn(),
  getKaneo: vi.fn(),
  resolveChannel: vi.fn(),
  channelMembers: vi.fn(),
  getUser: vi.fn(),
}));

vi.mock("../../lib/mcp/tools.ts", () => ({ listUserMcpTools: async () => [], callUserMcpTool: async () => "" }));
vi.mock("../../lib/secrets.ts", () => ({
  runWithSecrets: (_use: unknown, input: unknown, run: (resolved: unknown) => Promise<unknown>) => run(input),
}));
vi.mock("../../lib/memory/access.ts", async (original) => ({
  ...(await original<object>()),
  channelAudience: async () => "internal",
  getActiveMapping: mocks.getActiveMapping,
}));
vi.mock("../../lib/linear/index.ts", async (original) => ({ ...(await original<object>()), getConnection: mocks.getLinear }));
vi.mock("../../lib/kaneo/index.ts", async (original) => ({ ...(await original<object>()), getConnection: mocks.getKaneo }));
vi.mock("../../lib/slack/api.ts", async (original) => ({
  ...(await original<object>()),
  resolveChannel: mocks.resolveChannel,
  channelMembers: mocks.channelMembers,
}));
vi.mock("../../lib/accounts.ts", async (original) => ({ ...(await original<object>()), getUser: mocks.getUser }));

const integrations = (await import("../../agent/tools/integrations.ts")).default as unknown as {
  events: Record<string, (event: unknown, ctx: unknown) => Promise<Record<string, Tool> | null>>;
};
const { REHEARSAL_KIND } = await import("../../lib/rehearsal/guard.ts");
const { integrationsPrompt } = await import("../../lib/agent/integrations.ts");
const { recentTasks } = await import("../../lib/kaneo/activity.ts");

type Tool = { inputSchema: { shape: Record<string, unknown> }; execute: (input: unknown, ctx: unknown) => Promise<string> };

const connection = {
  id: "c1",
  projectId: "p1",
  workspaceId: "w1",
  workspaceSlug: "av",
  workspaceName: "AV",
  kaneoProjectId: "k1",
  kaneoProjectSlug: "MAN",
  kaneoProjectName: "Manfrod",
  connectedByUserId: null,
  insertedAt: new Date(),
  updatedAt: new Date(),
};
const task = {
  id: "t1",
  projectId: "k1",
  number: 7,
  title: "Fix login",
  description: "It breaks",
  status: "in-progress",
  priority: "high",
  dueDate: null,
  createdAt: "2026-12-01T10:00:00Z",
  userId: "m1",
  assigneeName: "Natalia",
};
const columns = [
  { id: "a", name: "To Do", slug: "to-do", position: 0, isFinal: false },
  { id: "b", name: "In Progress", slug: "in-progress", position: 1, isFinal: false },
  { id: "c", name: "Done", slug: "done", position: 2, isFinal: true },
];

type Handler = (url: URL, body: any) => unknown;
let routes: Record<string, Handler>;
let sent: { call: string; body: any }[];

const writes = () => sent.filter(({ call }) => !call.startsWith("GET"));

const toolsIn = async (channelId: string, kind = "slack") =>
  (await integrations.events["turn.started"](
    {},
    {
      session: {
        id: "session-1",
        auth: { current: { principalId: "user-1", attributes: { userId: "user-1", kind, channelId } }, initiator: null },
      },
    },
  )) ?? {};

beforeEach(() => {
  vi.clearAllMocks();
  sent = [];
  routes = {
    "GET /column/k1": () => columns,
    "GET /task/by-ticket-id/MAN-7": () => task,
    "GET /workspace/w1/members": () => [{ id: "m2", name: "Mateusz K", email: "Mateusz@example.com" }],
    "GET /label/workspace/w1": () => [
      { id: "on-another-task", name: "Bug", taskId: "t9" },
      { id: "definition", name: "Bug", taskId: null },
      { id: "unasked", name: "Feature", taskId: null },
    ],
    "GET /label/task/t1": () => [],
    "PUT /label/definition/task": () => ({}),
    "PUT /task/status/t1": () => task,
    "PUT /task/title/t1": () => task,
    "POST /comment/t1": () => ({}),
    "POST /task/k1": (_url, body) => ({ ...task, assigneeName: undefined, number: 8, ...body }),
  };
  vi.stubGlobal("fetch", async (input: URL, init: RequestInit) => {
    const url = new URL(input);
    const call = `${init.method} ${url.pathname.replace(/^\/api/, "")}`;
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    expect(url.origin).toBe("https://kaneo.test");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer bot-key");
    sent.push({ call, body });
    const result = routes[call]?.(url, body);
    if (result instanceof Response) return result;
    return result === undefined ? Response.json({ message: "Not found" }, { status: 404 }) : Response.json(result);
  });
  mocks.getActiveMapping.mockImplementation(async (channel: string) =>
    channel === "C1" ? { projectId: "p1", project: { name: "Manfrod" } } : null,
  );
  mocks.getLinear.mockResolvedValue(null);
  mocks.getKaneo.mockResolvedValue(connection);
  mocks.resolveChannel.mockResolvedValue({ ok: true, id: "C1" });
  mocks.channelMembers.mockResolvedValue(["U1"]);
  mocks.getUser.mockResolvedValue({ slackId: "U1", name: "Mateusz", email: "mateusz@example.com", image: null });
});

describe("Kaneo tools in a project channel", () => {
  it("replace the Linear ones, in the tool list and in the prompt", async () => {
    const names = Object.keys(await toolsIn("C1"));
    expect(names).toContain("kaneo-create-task");
    expect(names.filter((name) => name.startsWith("linear-"))).toEqual([]);
    const prompt = await integrationsPrompt("", "C1");
    expect(prompt).toContain("tracks its tasks in Kaneo (project Manfrod)");
    expect(prompt).not.toContain("- Linear:");
  });

  it("are absent when the project uses Linear", async () => {
    mocks.getKaneo.mockResolvedValue(null);
    mocks.getLinear.mockResolvedValue({ mode: "app", linearTeamId: "t", linearTeamName: "AV" });
    const names = Object.keys(await toolsIn("C1"));
    expect(names).toContain("linear-create-issue");
    expect(names.filter((name) => name.startsWith("kaneo-"))).toEqual([]);
    expect(await integrationsPrompt("", "C1")).not.toContain("Kaneo");
  });

  it("create a task in the first open column, for the person asking, with a label definition", async () => {
    const tools = await toolsIn("C1");
    const result = await tools["kaneo-create-task"].execute({ title: "New", assignee: "me", labels: ["bug"], dueDate: "2026-12-24" }, {});
    expect(result).toContain("MAN-8 [To Do] New (Mateusz K) — https://kaneo.test/av/task/MAN-8");
    expect(writes()).toEqual([
      {
        call: "POST /task/k1",
        body: {
          title: "New",
          userId: "m2",
          dueDate: "2026-12-23T23:00:00.000Z",
          description: "_via Manfrod, requested by Mateusz_",
          priority: "no-priority",
          status: "to-do",
        },
      },
      { call: "PUT /label/definition/task", body: { taskId: "t1" } },
    ]);
  });

  it("change only what differs and report what failed", async () => {
    const tools = await toolsIn("C1");
    expect(await tools["kaneo-update-task"].execute({ identifier: "MAN-7", state: "In Progress" }, {})).toBe(
      "MAN-7 already had the requested state; nothing changed.",
    );
    expect(writes()).toEqual([]);
    routes["PUT /task/title/t1"] = () => Response.json({ message: "Locked" }, { status: 409 });
    const result = await tools["kaneo-update-task"].execute({ identifier: "7", state: "done", title: "Other" }, {});
    expect(writes().map(({ call }) => call)).toEqual(["PUT /task/title/t1", "PUT /task/status/t1"]);
    expect(result).toContain("zmieniono: state");
    expect(result).toContain("Nie udało się zmienić: title: Locked");
  });

  it("refuse an unknown status and list the valid ones", async () => {
    const tools = await toolsIn("C1");
    expect(await tools["kaneo-update-task"].execute({ identifier: "MAN-7", state: "Merged" }, {})).toContain(
      "Dostępne: To Do, In Progress, Done, Planned, Archived",
    );
    expect(writes()).toEqual([]);
  });

  it("never touch a task of another Kaneo project the bot can see", async () => {
    routes["GET /task/by-ticket-id/SECRET-1"] = () => ({ ...task, id: "secret", projectId: "k2", title: "Secret" });
    const tools = await toolsIn("C1");
    for (const [name, input] of [
      ["kaneo-get-task", {}],
      ["kaneo-update-task", { title: "x" }],
      ["kaneo-comment-task", { body: "x" }],
    ] as const) {
      const result = await tools[name].execute({ identifier: "SECRET-1", ...input }, {});
      expect(result, name).toContain("Nie znaleziono zadania SECRET-1");
    }
    expect(writes()).toEqual([]);
  });

  it("tell the person about the rate limit instead of waiting", async () => {
    routes["GET /column/k1"] = () => new Response("{}", { status: 429, headers: { "retry-after": "30" } });
    const tools = await toolsIn("C1");
    expect(await tools["kaneo-list-tasks"].execute({}, {})).toContain("spróbuj ponownie za 30 s");
  });

  it("simulate writes in a rehearsal", async () => {
    const tools = await toolsIn("C1", REHEARSAL_KIND);
    expect(await tools["kaneo-create-task"].execute({ title: "x" }, {})).toContain("[rehearsal] not executed");
    expect(sent).toEqual([]);
  });
});

describe("Kaneo tools in a DM", () => {
  it("work for a project channel the person is in", async () => {
    const tools = await toolsIn("D1");
    expect(tools["kaneo-comment-task"].inputSchema.shape).toHaveProperty("channel");
    expect(await tools["kaneo-comment-task"].execute({ channel: "#manfrod", identifier: "MAN-7", body: "hi" }, {})).toContain("MAN-7");
    expect(writes()).toEqual([{ call: "POST /comment/t1", body: { content: "hi\n\n_via Manfrod, requested by Mateusz_" } }]);
  });

  it("refuse a channel the person is not in, an unknown person and a channel without Kaneo", async () => {
    const tools = await toolsIn("D1");
    const inputs = {
      "kaneo-list-tasks": {},
      "kaneo-get-task": { identifier: "MAN-7" },
      "kaneo-search-tasks": { term: "x" },
      "kaneo-create-task": { title: "x" },
      "kaneo-update-task": { identifier: "MAN-7", title: "x" },
      "kaneo-comment-task": { identifier: "MAN-7", body: "x" },
    };
    const refusals = async (message: string) => {
      for (const [name, input] of Object.entries(inputs))
        expect(await tools[name].execute({ channel: "#manfrod", ...input }, {}), name).toContain(message);
    };
    mocks.channelMembers.mockResolvedValue(["U2"]);
    await refusals("not a member of <#C1>");
    mocks.getUser.mockResolvedValue(null);
    await refusals("I don't know who you are");
    mocks.getKaneo.mockResolvedValue(null);
    await refusals("no project connected to Kaneo");
    expect(sent).toEqual([]);
  });
});

describe("recentTasks", () => {
  it("dates tasks from their history and drops the ones not touched since", async () => {
    const byStatus: Record<string, object[]> = {
      "in-progress": [task],
      done: [{ ...task, id: "t2", number: 5, status: "done" }],
    };
    routes["GET /task/tasks/k1"] = (url) => ({
      data: { columns: [{ tasks: byStatus[url.searchParams.get("status")!] ?? [] }], plannedTasks: [], archivedTasks: [] },
      pagination: { totalPages: 1 },
    });
    routes["GET /activity/t1"] = () => [{ type: "comment", createdAt: "2026-12-10T10:00:00Z" }];
    routes["GET /activity/t2"] = () => [
      { type: "comment", createdAt: "2026-12-21T09:00:00Z" },
      { type: "status_changed", createdAt: "2026-12-20T09:00:00Z", eventData: { newStatus: "done" } },
    ];
    const recent = await recentTasks(connection, new Date("2026-12-15T00:00:00Z"));
    expect(recent).toMatchObject([{ identifier: "MAN-5", updatedAt: "2026-12-21T09:00:00Z", completedAt: "2026-12-20T09:00:00Z" }]);
  });
});
