import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  row: { limit: "1.00" as string | null, ownerUserId: "franek", label: "weekly_report" } as Record<string, unknown> | null,
  updates: [] as unknown[],
  logJobEvent: vi.fn(async () => ({})),
  addUpdate: vi.fn(async () => {}),
  post: vi.fn(async (..._args: unknown[]) => ({ ok: true, body: { ts: "1.1" } })),
  respond: vi.fn(async (..._args: unknown[]) => true),
  startThread: vi.fn(async (..._args: unknown[]) => ({ ok: true, threadTs: "500.1" })),
  runRecurringJob: vi.fn(async (..._args: unknown[]) => {}),
  runTaskCheck: vi.fn(async (..._args: unknown[]) => {}),
}));

vi.mock("../../lib/db/index.ts", () => {
  const query = { from: () => query, where: () => query, limit: async () => (mocks.row ? [mocks.row] : []) };
  const update = { set: (values: unknown) => (mocks.updates.push(values), update), where: async () => {} };
  return {
    db: { select: () => query, update: () => update },
    tables: {
      recurringReminders: { id: "id", maxCostUsd: "max", userId: "user", name: "name", updatedAt: "u" },
      agentTasks: { id: "id", maxCostUsd: "max", ownerUserId: "owner", title: "title", updatedAt: "u" },
    },
  };
});
vi.mock("../../lib/tasks/job-records.ts", () => ({ logJobEvent: mocks.logJobEvent }));
vi.mock("../../lib/tasks/index.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/tasks/index.ts")>()),
  addUpdate: mocks.addUpdate,
}));
vi.mock("../../lib/agent-settings.ts", () => ({ channelLanguage: async () => ({ code: "pl", name: "Polish" }) }));
vi.mock("../../lib/proactive.ts", () => ({ startThread: mocks.startThread }));
vi.mock("../../lib/slack/api.ts", () => ({ post: mocks.post, respond: mocks.respond }));
vi.mock("../../lib/jobs/execute.ts", () => ({ runRecurringJob: mocks.runRecurringJob }));
vi.mock("../../lib/tasks/run.ts", () => ({ runTaskCheck: mocks.runTaskCheck }));
vi.mock("../../lib/accounts.ts", () => ({
  getUserBySlackId: async (slackId: string) =>
    ({ U_FRANEK: { id: "franek", slackId: "U_FRANEK" }, U_ADMIN: { id: "admin", slackId: "U_ADMIN" } })[slackId] ?? null,
}));

const {
  addCost,
  COST_LIMIT_DISMISS_ACTION_ID,
  COST_LIMIT_ONCE_ACTION_ID,
  COST_LIMIT_RAISE_ACTION_ID,
  costLimitBlocks,
  noteModel,
  recordCostStop,
  startCostTracking,
  stopCostTracking,
} = await import("../../lib/tasks/cost-limit.ts");
const { handleCostLimitAction } = await import("../../lib/tasks/cost-limit-actions.ts");

const recurring = { recurringReminderId: "job-1", taskId: null };
const dm = { channelId: "D1", threadTs: null, key: "recurring:job-1" };

const click = (actionId: string, slackUser = "U_FRANEK", value = JSON.stringify({ r: "job-1", t: null, l: 2 })) => ({
  user: { id: slackUser },
  channel: { id: "D1" },
  container: { thread_ts: "500.1" },
  response_url: "https://hooks.slack.com/actions/1",
  actions: [{ action_id: actionId, value }],
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.row = { limit: "1.00", ownerUserId: "franek", label: "weekly_report" };
  mocks.updates = [];
});

describe("cost limit per run", () => {
  it("stops a run once it spends its limit, once, records why and asks the owner in a new job thread", async () => {
    await startCostTracking("s1", recurring, dm);
    expect(addCost("s1", { costUsd: 0.6 })).toBeNull();
    const stopped = addCost("s1", { costUsd: 0.5 });
    expect(stopped).toMatchObject({ limit: 1, spent: 1.1 });
    expect(addCost("s1", { costUsd: 5 })).toBeNull();
    await recordCostStop(stopped!);
    expect(mocks.logJobEvent).toHaveBeenCalledWith("job-1", expect.objectContaining({ kind: "cost_limit" }));
    expect(mocks.startThread).toHaveBeenCalledWith("D1", "weekly_report", "recurring:job-1");
    const [endpoint, body] = mocks.post.mock.calls[0] as [string, Record<string, unknown>];
    expect(endpoint).toBe("chat.postMessage");
    expect(body).toMatchObject({ channel: "D1", thread_ts: "500.1" });
    expect(JSON.stringify(body.blocks)).toContain("$1.10");
    expect(JSON.stringify(body.blocks)).toContain("Zwiększ na stałe do $2.00");
  });

  it("uses a one-time limit, prices tokens by model and posts in the task's own thread", async () => {
    await startCostTracking("s2", { recurringReminderId: null, taskId: "task-1" }, { channelId: "C1", threadTs: "9.9", key: null }, "3");
    noteModel("s2", "openrouter/anthropic/claude-opus-5.5");
    expect(addCost("s2", { input_tokens: 300_000 })).toBeNull();
    const stopped = addCost("s2", { input_tokens: 500_000 });
    expect(stopped?.limit).toBe(3);
    await recordCostStop(stopped!);
    expect(mocks.addUpdate).toHaveBeenCalledWith("task-1", expect.stringContaining("$3.00"));
    expect(mocks.startThread).not.toHaveBeenCalled();
    expect(mocks.post).toHaveBeenCalledWith("chat.postMessage", expect.objectContaining({ channel: "C1", thread_ts: "9.9" }));
  });

  it("does not track runs without a job, without a limit, or after the turn ends", async () => {
    await startCostTracking("s3", { recurringReminderId: null, taskId: null }, dm);
    expect(addCost("s3", { costUsd: 100 })).toBeNull();
    mocks.row = { limit: null, ownerUserId: "franek", label: "x" };
    await startCostTracking("s4", recurring, dm);
    expect(addCost("s4", { costUsd: 100 })).toBeNull();
    mocks.row = { limit: "1.00", ownerUserId: "franek", label: "x" };
    await startCostTracking("s5", recurring, dm);
    stopCostTracking("s5");
    expect(addCost("s5", { costUsd: 100 })).toBeNull();
  });

  it("offers only to leave it when the limit is already the highest allowed", () => {
    const blocks = costLimitBlocks({ scope: recurring, limit: 20, spent: 20.4 }, "job", "en");
    const ids = blocks[1].elements.map((element: { action_id: string }) => element.action_id);
    expect(ids).toEqual([COST_LIMIT_DISMISS_ACTION_ID]);
  });
});

describe("cost limit buttons", () => {
  it.each(["U_ADMIN", "U_NOBODY"])("refuses %s, who does not own the job, without changing or running anything", async (slackUser) => {
    for (const action of [COST_LIMIT_RAISE_ACTION_ID, COST_LIMIT_ONCE_ACTION_ID, COST_LIMIT_DISMISS_ACTION_ID]) {
      await handleCostLimitAction(click(action, slackUser));
    }
    expect(mocks.updates).toEqual([]);
    expect(mocks.runRecurringJob).not.toHaveBeenCalled();
    expect(mocks.respond).not.toHaveBeenCalled();
    expect(mocks.post.mock.calls.map(([endpoint]) => endpoint)).toEqual(Array(3).fill("chat.postEphemeral"));
  });

  it("refuses a malformed button value", async () => {
    await handleCostLimitAction(click(COST_LIMIT_RAISE_ACTION_ID, "U_FRANEK", "{bad"));
    expect(mocks.updates).toEqual([]);
    expect(mocks.runRecurringJob).not.toHaveBeenCalled();
  });

  it("raises the limit for good and finishes the run with it", async () => {
    await handleCostLimitAction(click(COST_LIMIT_RAISE_ACTION_ID));
    expect(mocks.updates).toEqual([expect.objectContaining({ maxCostUsd: "2.00" })]);
    expect(mocks.runRecurringJob).toHaveBeenCalledWith("job-1", "franek", { costLimitUsd: 2 });
    expect(JSON.stringify(mocks.respond.mock.calls[0])).toContain("$2.00");
  });

  it("finishes once without changing the stored limit, caps forged amounts and reruns tasks", async () => {
    await handleCostLimitAction(click(COST_LIMIT_ONCE_ACTION_ID, "U_FRANEK", JSON.stringify({ r: null, t: "task-1", l: 999 })));
    expect(mocks.updates).toEqual([]);
    expect(mocks.runTaskCheck).toHaveBeenCalledWith("task-1", { costLimitUsd: 20 });
  });

  it("leaves it without running anything", async () => {
    await handleCostLimitAction(click(COST_LIMIT_DISMISS_ACTION_ID));
    expect(mocks.updates).toEqual([]);
    expect(mocks.runRecurringJob).not.toHaveBeenCalled();
    expect(mocks.respond).toHaveBeenCalledWith("https://hooks.slack.com/actions/1", expect.objectContaining({ replace_original: true }));
  });
});
