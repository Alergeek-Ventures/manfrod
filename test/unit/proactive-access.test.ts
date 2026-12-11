import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const chain: Record<string, unknown> = {};
  for (const method of ["select", "from", "where", "orderBy"]) chain[method] = () => chain;
  chain.limit = async () => [];
  return {
    chain,
    sendToSlack: vi.fn(async (..._args: unknown[]) => {}),
    readOnlyAccess: vi.fn(async (userId: string, channelId: string) => ({
      writeAccess: [`private/${userId}`],
      readableLevels: [`private/${userId}`, "internal", `dm:${channelId}`],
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
vi.mock("../../lib/memory/access.ts", () => ({ readOnlyAccess: mocks.readOnlyAccess }));
vi.mock("../../lib/proactive-limits.ts", () => ({ THREAD_REUSE_DAYS: 7 }));
vi.mock("../../lib/proactive-bindings.ts", () => ({ taskThreadKey: (id: string) => `task:${id}` }));
vi.mock("../../lib/slack/api.ts", () => ({ post: vi.fn(), deleteMessage: vi.fn() }));
vi.mock("../../lib/tasks/index.ts", () => ({
  getTask: mocks.getTask,
  closeTask: vi.fn(),
  markChecked: async (task: unknown) => task,
  isFinalCheck: () => false,
  recentUpdates: async () => [],
  scheduleCheck: vi.fn(),
}));
vi.mock("../../lib/tasks/dms.ts", () => ({ taskDms: mocks.taskDms, repliedSince: mocks.repliedSince }));

const { deliverProactive, continueProactive, proactiveAccess } = await import("../../lib/proactive.ts");
const { runTaskCheck, taskAccess } = await import("../../lib/tasks/run.ts");

type Auth = { attributes: Record<string, string | string[]> };
const authOfCall = (index = 0) => mocks.sendToSlack.mock.calls[index][2] as Auth;

const FRANEK_DM = "D_franek";
const FRANEK_ACCESS = { writeAccess: ["private/franek"], readableLevels: ["private/franek", "internal", `dm:${FRANEK_DM}`] };

beforeEach(() => vi.clearAllMocks());

describe("proactiveAccess", () => {
  it("gives a run without access the same access as the person's own DM", async () => {
    expect(await proactiveAccess("franek", FRANEK_DM)).toEqual(FRANEK_ACCESS);
    expect(mocks.readOnlyAccess).toHaveBeenCalledWith("franek", FRANEK_DM);
  });

  it("keeps non-empty access and fills only the empty one", async () => {
    expect(await proactiveAccess("franek", FRANEK_DM, { writeAccess: ["internal"], readableLevels: ["internal"] })).toEqual({
      writeAccess: ["internal"],
      readableLevels: ["internal"],
    });
    expect(mocks.readOnlyAccess).not.toHaveBeenCalled();
    expect(await proactiveAccess("franek", FRANEK_DM, { writeAccess: ["internal"], readableLevels: [] })).toEqual({
      writeAccess: ["internal"],
      readableLevels: FRANEK_ACCESS.readableLevels,
    });
  });
});

describe("deliverProactive and continueProactive", () => {
  it("start a recurring job's run with the person's DM access", async () => {
    await deliverProactive("franek", "check limits", { kind: "trigger", key: "recurring:bb0d57cb" });
    expect(authOfCall().attributes).toMatchObject({ ...FRANEK_ACCESS, kind: "trigger", channelId: FRANEK_DM, userId: "franek" });
  });

  it("keep access attributes that are set", async () => {
    await deliverProactive("franek", "check", { kind: "task", attributes: { writeAccess: ["internal"], readableLevels: ["internal"] } });
    expect(authOfCall().attributes).toMatchObject({ writeAccess: ["internal"], readableLevels: ["internal"] });
  });

  it("fill empty access attributes", async () => {
    await deliverProactive("franek", "check", { kind: "task", attributes: { writeAccess: [], readableLevels: [] } });
    expect(authOfCall().attributes).toMatchObject(FRANEK_ACCESS);
  });

  it("continue a DM thread with the person's DM access", async () => {
    await continueProactive("franek", "follow up", { channelId: FRANEK_DM, threadTs: "5.1" }, { kind: "trigger", key: "trigger:t1" });
    expect(authOfCall().attributes).toMatchObject({ ...FRANEK_ACCESS, threadTs: "5.1" });
  });

  it("continue a DM thread keeping access attributes that are set", async () => {
    await continueProactive(
      "franek",
      "follow up",
      { channelId: FRANEK_DM, threadTs: "5.1" },
      { kind: "trigger", attributes: { writeAccess: ["internal"], readableLevels: ["internal"] } },
    );
    expect(authOfCall().attributes).toMatchObject({ writeAccess: ["internal"], readableLevels: ["internal"] });
  });
});

const TASK_ID = "00000000-0000-4000-8000-000000000001";

const task = (overrides: Record<string, unknown> = {}) => ({
  id: TASK_ID,
  title: "AI subscriptions",
  goal: "Every developer reports their plan",
  successCriteria: "All answered",
  plan: null,
  ownerUserId: "franek",
  channelId: FRANEK_DM,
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

describe("taskAccess", () => {
  it("fills the empty access of a task a recurring job created", async () => {
    expect(await taskAccess(task() as never)).toEqual(FRANEK_ACCESS);
  });

  it("keeps the access a task stored", async () => {
    const stored = { readableLevels: ["internal"], writeAccess: ["internal"] };
    expect(await taskAccess(task(stored) as never)).toEqual(stored);
    expect(mocks.readOnlyAccess).not.toHaveBeenCalled();
  });
});

describe("runTaskCheck for a task a recurring job created", () => {
  const konradReplied = () =>
    mocks.taskDms.mockResolvedValue([{ recipientUserId: "konrad", insertedAt: new Date("2026-10-29T12:00:00Z") }]);

  it.each([
    ["thread-less", null],
    ["in a thread", "1793693062.078299"],
  ])("lets a %s check save notes in the owner's space", async (_label, threadTs) => {
    mocks.getTask.mockResolvedValue(task({ threadTs }));
    konradReplied();
    await runTaskCheck(TASK_ID);
    expect(mocks.sendToSlack).toHaveBeenCalledTimes(1);
    const [, prompt] = mocks.sendToSlack.mock.calls[0] as [unknown, string];
    expect(authOfCall().attributes).toMatchObject({ ...FRANEK_ACCESS, kind: "task", taskId: TASK_ID, userId: "franek" });
    expect(prompt).toContain("Konrad <@U_konrad>");
    expect(prompt).toContain("replied since");
  });

  it("keeps the access a task stored", async () => {
    const stored = { readableLevels: ["private/franek", "internal"], writeAccess: ["private/franek"] };
    mocks.getTask.mockResolvedValue(task({ threadTs: "1.1", ...stored }));
    await runTaskCheck(TASK_ID);
    expect(authOfCall().attributes).toMatchObject(stored);
    expect(mocks.readOnlyAccess).not.toHaveBeenCalled();
  });
});
