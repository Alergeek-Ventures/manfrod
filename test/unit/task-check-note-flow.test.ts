import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const chain: Record<string, unknown> = {};
  for (const method of ["select", "from", "where", "orderBy"]) chain[method] = () => chain;
  chain.limit = async () => [];
  return {
    chain,
    sendToSlack: vi.fn(async (..._args: unknown[]) => {}),
    readOnlyAccess: vi.fn(async (userId: string, _channelId: string) => ({
      writeAccess: [`private/${userId}`],
      readableLevels: [`private/${userId}`, "internal", "external/all"],
    })),
    getUser: vi.fn(async (id: string) => ({
      id,
      name: id === "konrad" ? "Konrad" : "Franek",
      slackId: `U_${id}`,
      slackDmChannelId: `D_${id}`,
    })),
    getTask: vi.fn(),
    taskDms: vi.fn(async (..._args: unknown[]) => [] as unknown[]),
    repliedSince: vi.fn(async (..._args: unknown[]) => true),
    createNode: vi.fn(async (..._args: unknown[]) => ({ id: "new-note" })),
    flagMessage: vi.fn(async (..._args: unknown[]) => {}),
    addUpdate: vi.fn(async (..._args: unknown[]) => {}),
  };
});

vi.mock("../../lib/db/index.ts", () => ({ db: mocks.chain, tables: { proactiveThreads: {} } }));
vi.mock("../../lib/accounts.ts", () => ({ getUser: mocks.getUser }));
vi.mock("../../lib/agent-settings.ts", () => ({
  internalLanguage: async () => "Polish",
  channelLanguage: async () => ({ audience: "internal", code: "pl", name: "Polish" }),
}));
vi.mock("../../lib/agent/titles.ts", () => ({ threadTitle: async (text: string) => text }));
vi.mock("../../lib/inngest/client.ts", () => ({ EVENTS: {}, sendEvent: vi.fn() }));
vi.mock("../../lib/inngest/runtime.ts", () => ({ agentRuntime: () => ({ sendToSlack: mocks.sendToSlack }) }));
vi.mock("../../lib/log.ts", () => ({ logger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock("../../lib/memory/access.ts", () => ({
  readOnlyAccess: mocks.readOnlyAccess,
  privateLevel: (userId: string) => `private/${userId}`,
}));
vi.mock("../../lib/memory/nodes.ts", () => ({ createNode: mocks.createNode, ValidationError: class extends Error {} }));
vi.mock("../../lib/memory/pending.ts", () => ({ flagMessage: mocks.flagMessage }));
vi.mock("../../lib/voyage.ts", () => ({ embedQuery: async () => [0.1] }));
vi.mock("../../lib/secrets.ts", () => ({
  runWithSecrets: (_use: unknown, input: unknown, run: (resolved: unknown) => Promise<unknown>) => run(input),
}));
vi.mock("../../lib/proactive-limits.ts", () => ({ THREAD_REUSE_DAYS: 7 }));
vi.mock("../../lib/proactive-bindings.ts", () => ({ taskThreadKey: (id: string) => `task:${id}` }));
vi.mock("../../lib/slack/api.ts", () => ({ post: vi.fn(), deleteMessage: vi.fn() }));
vi.mock("../../lib/tasks/index.ts", () => ({
  getTask: mocks.getTask,
  addUpdate: mocks.addUpdate,
  closeTask: vi.fn(),
  markChecked: async (task: unknown) => task,
  isFinalCheck: () => false,
  recentUpdates: async () => [],
  scheduleCheck: vi.fn(),
}));
vi.mock("../../lib/tasks/dms.ts", () => ({ taskDms: mocks.taskDms, repliedSince: mocks.repliedSince }));

type Tool = { execute: (input: unknown, ctx: unknown) => Promise<string> };
const createNote = (await import("../../agent/tools/create-note.ts")).default as unknown as Tool;
const { runTaskCheck } = await import("../../lib/tasks/run.ts");

const TASK_ID = "00000000-0000-4000-8000-000000000001";
const ANSWER = "Konrad: Claude Max, limit resets on Friday";

const task = (overrides: Record<string, unknown> = {}) => ({
  id: TASK_ID,
  title: "AI subscriptions",
  goal: "Every developer reports their plan",
  successCriteria: "All answered",
  plan: null,
  ownerUserId: "franek",
  channelId: "D_franek",
  threadTs: null,
  status: "active",
  checks: 1,
  checkEveryMinutes: 120,
  deadline: null,
  insertedAt: new Date("2026-10-29T11:21:00Z"),
  readableLevels: [],
  writeAccess: [],
  ...overrides,
});

async function saveAnswerFromCheck(): Promise<{ prompt: string; result: string }> {
  await runTaskCheck(TASK_ID);
  expect(mocks.sendToSlack).toHaveBeenCalledTimes(1);
  const [, prompt, auth] = mocks.sendToSlack.mock.calls[0] as [unknown, string, unknown];
  const result = await createNote.execute(
    { content: ANSWER },
    { toolName: "create-note", session: { id: "s", auth: { current: auth, initiator: null } } },
  );
  return { prompt, result };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.taskDms.mockResolvedValue([{ recipientUserId: "konrad", insertedAt: new Date("2026-10-29T12:00:00Z") }]);
});

describe("saving a reply to a send-dm from a task check", () => {
  it.each([
    ["thread-less", null],
    ["in a thread", "1793693062.078299"],
  ])("writes into the owner's private space for a legacy %s task", async (_label, threadTs) => {
    mocks.getTask.mockResolvedValue(task({ threadTs }));
    const { prompt, result } = await saveAnswerFromCheck();
    expect(prompt).toContain("Konrad <@U_konrad>");
    expect(prompt).toContain("replied since");
    expect(result).toBe("Created note in slipbox: new-note");
    expect(mocks.createNode).toHaveBeenCalledWith("franek", ["private/franek"], { content: ANSWER, embedding: [0.1] });
    expect(mocks.flagMessage).not.toHaveBeenCalled();
    expect(mocks.addUpdate).not.toHaveBeenCalled();
  });

  it("never widens the channel access a task stored", async () => {
    mocks.getTask.mockResolvedValue(
      task({ channelId: "C1", threadTs: "1793693062.078299", writeAccess: ["internal"], readableLevels: ["internal", "external/all"] }),
    );
    const { result } = await saveAnswerFromCheck();
    expect(result).toBe("Created note in slipbox: new-note");
    expect(mocks.createNode).toHaveBeenCalledWith("franek", ["internal"], { content: ANSWER, embedding: [0.1] });
    expect(mocks.readOnlyAccess).not.toHaveBeenCalled();
  });

  it("keeps a client channel's access", async () => {
    mocks.getTask.mockResolvedValue(
      task({
        channelId: "C2",
        threadTs: "1793693062.078299",
        writeAccess: ["external/acme"],
        readableLevels: ["external/acme", "external/all"],
      }),
    );
    await saveAnswerFromCheck();
    expect(mocks.createNode).toHaveBeenCalledWith("franek", ["external/acme"], { content: ANSWER, embedding: [0.1] });
    expect(mocks.readOnlyAccess).not.toHaveBeenCalled();
  });
});
