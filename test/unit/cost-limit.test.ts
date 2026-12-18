import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const mocks = vi.hoisted(() => ({
  budgeted: { limit: "1.00", ownerUserId: "franek", label: "weekly_report" } as Row | null,
  stops: [] as Row[],
  limitUpdates: [] as Row[],
  logJobEvent: vi.fn(async () => ({})),
  addUpdate: vi.fn(async () => {}),
  post: vi.fn(async (..._args: unknown[]) => ({ ok: true, body: { ts: "600.1" } })),
  startThread: vi.fn(async (..._args: unknown[]) => ({ ok: true, threadTs: "500.1" })),
  runRecurringJob: vi.fn(async (..._args: unknown[]) => {}),
  runTaskCheck: vi.fn(async (..._args: unknown[]) => {}),
  thread: { kind: "thread", channelId: "D1", threadTs: "500.1" } as Row,
}));

vi.mock("drizzle-orm", () => ({
  and: (...conditions: unknown[]) => ({ and: conditions.filter(Boolean) }),
  or: (...conditions: unknown[]) => ({ or: conditions }),
  eq: (column: string, value: unknown) => ({ column, value }),
}));

type Condition = { and?: Condition[]; or?: Condition[]; column?: string; value?: unknown };
const matches = (row: Row, condition: Condition): boolean =>
  condition.and
    ? condition.and.every((part) => matches(row, part))
    : condition.or
      ? condition.or.some((part) => matches(row, part))
      : row[condition.column!] === condition.value;

vi.mock("../../lib/db/index.ts", () => {
  const table = (name: string) =>
    new Proxy({ name } as Record<string, string>, { get: (target, key) => (key === "name" ? target.name : String(key)) });
  const STOPS = table("stops");
  const select = () => {
    let from: unknown = null;
    let condition: Condition = {};
    const query = {
      from: (source: unknown) => ((from = source), query),
      where: (where: Condition) => ((condition = where), query),
      limit: async () => (from === STOPS ? mocks.stops.filter((row) => matches(row, condition)) : mocks.budgeted ? [mocks.budgeted] : []),
    };
    return query;
  };
  const update = (target: unknown) => {
    let values: Row = {};
    const chain = {
      set: (set: Row) => ((values = set), chain),
      where: (condition: Condition) => {
        const hit = target === STOPS ? mocks.stops.filter((row) => matches(row, condition)) : [];
        if (target === STOPS) for (const row of hit) Object.assign(row, values);
        else mocks.limitUpdates.push(values);
        const result = Promise.resolve(undefined) as Promise<undefined> & { returning: () => Promise<Row[]> };
        result.returning = async () => hit;
        return result;
      },
    };
    return chain;
  };
  const insert = () => ({
    values: (values: Row) => ({
      returning: async () => {
        const row = { id: `stop-${mocks.stops.length + 1}`, status: "pending", messageTs: null, ...values };
        mocks.stops.push(row);
        return [row];
      },
    }),
  });
  return {
    db: { select, update, insert },
    tables: {
      recurringReminders: table("reminders"),
      agentTasks: table("tasks"),
      costLimitStops: STOPS,
    },
  };
});
vi.mock("../../db/drizzle/schema.ts", () => ({}));
vi.mock("../../lib/tasks/job-records.ts", () => ({ logJobEvent: mocks.logJobEvent }));
vi.mock("../../lib/tasks/index.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/tasks/index.ts")>()),
  addUpdate: mocks.addUpdate,
}));
vi.mock("../../lib/agent-settings.ts", () => ({ channelLanguage: async () => ({ code: "pl", name: "Polish" }) }));
vi.mock("../../lib/proactive.ts", () => ({ startThread: mocks.startThread }));
vi.mock("../../lib/slack/api.ts", () => ({ post: mocks.post }));
vi.mock("../../lib/jobs/execute.ts", () => ({ runRecurringJob: mocks.runRecurringJob }));
vi.mock("../../lib/tasks/run.ts", () => ({ runTaskCheck: mocks.runTaskCheck }));
vi.mock("../../agent/lib/run-thread.ts", () => ({ conversationThread: async () => mocks.thread }));
vi.mock("../../lib/secrets.ts", () => ({
  runWithSecrets: (_use: unknown, input: unknown, run: (resolved: unknown) => Promise<unknown>) => run(input),
}));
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
const { pendingCostStopPrompt, suggestedLimit } = await import("../../lib/tasks/cost-limit-stops.ts");
type Tool = { execute: (input: unknown, ctx: unknown) => Promise<string> };
const tool = (await import("../../agent/tools/resolve-cost-limit.ts")).default as unknown as Tool;

const recurring = { recurringReminderId: "job-1", taskId: null };
const dm = { channelId: "D1", threadTs: null, key: "recurring:job-1" };

const pendingStop = (overrides: Row = {}): Row => ({
  id: "stop-1",
  ownerUserId: "franek",
  recurringReminderId: "job-1",
  taskId: null,
  channelId: "D1",
  threadTs: "500.1",
  messageTs: "600.1",
  limitUsd: "1.00",
  spentUsd: "1.10",
  status: "pending",
  ...overrides,
});

const click = (actionId: string, slackUser = "U_FRANEK", value = "stop-1") => ({
  user: { id: slackUser },
  channel: { id: "D1" },
  container: { thread_ts: "500.1" },
  actions: [{ action_id: actionId, value }],
});

const toolCtx = (userId: string, kind = "slack") => ({
  toolName: "resolve-cost-limit",
  session: {
    id: "s1",
    auth: {
      current: { principalId: userId, attributes: { userId, kind, channelId: "D1", threadTs: "500.1" } },
      initiator: null,
    },
  },
});

const posts = (endpoint: string) => mocks.post.mock.calls.filter(([name]) => name === endpoint).map(([, body]) => body as Row);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.budgeted = { limit: "1.00", ownerUserId: "franek", label: "weekly_report" };
  mocks.stops = [];
  mocks.limitUpdates = [];
});

describe("cost limit per run", () => {
  it("stops a run once it spends its limit, records it and asks the owner in a new job thread", async () => {
    mocks.stops.push(pendingStop({ id: "old" }));
    await startCostTracking("s1", recurring, dm);
    expect(addCost("s1", { costUsd: 0.6 })).toBeNull();
    const stopped = addCost("s1", { costUsd: 0.5 });
    expect(stopped).toMatchObject({ limit: 1, spent: 1.1 });
    expect(addCost("s1", { costUsd: 5 })).toBeNull();
    await recordCostStop(stopped!);
    expect(mocks.logJobEvent).toHaveBeenCalledWith("job-1", expect.objectContaining({ kind: "cost_limit" }));
    expect(mocks.startThread).toHaveBeenCalledWith("D1", "weekly_report", "recurring:job-1");
    expect(mocks.stops[0].status).toBe("left");
    expect(mocks.stops[1]).toMatchObject({ status: "pending", threadTs: "500.1", messageTs: "600.1", ownerUserId: "franek" });
    const [notice] = posts("chat.postMessage");
    expect(notice).toMatchObject({ channel: "D1", thread_ts: "500.1" });
    expect(JSON.stringify(notice.blocks)).toContain("Zwiększ na stałe do $1.30");
    expect(JSON.stringify(notice.blocks)).toContain("odpisz tutaj");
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
    expect(posts("chat.postMessage")[0]).toMatchObject({ channel: "C1", thread_ts: "9.9" });
  });

  it("does not track runs without a job, without a limit, or after the turn ends", async () => {
    await startCostTracking("s3", { recurringReminderId: null, taskId: null }, dm);
    expect(addCost("s3", { costUsd: 100 })).toBeNull();
    mocks.budgeted = { limit: null, ownerUserId: "franek", label: "x" };
    await startCostTracking("s4", recurring, dm);
    expect(addCost("s4", { costUsd: 100 })).toBeNull();
    mocks.budgeted = { limit: "1.00", ownerUserId: "franek", label: "x" };
    await startCostTracking("s5", recurring, dm);
    stopCostTracking("s5");
    expect(addCost("s5", { costUsd: 100 })).toBeNull();
  });

  it("suggests 30% more, rounded up to a cent and capped, and offers only to leave it at the cap", () => {
    expect(suggestedLimit(1)).toBe(1.3);
    expect(suggestedLimit(0.33)).toBe(0.43);
    expect(suggestedLimit(90)).toBe(100);
    const blocks = costLimitBlocks({ id: "stop-1", limit: 100, spent: 100.4 }, "job", "en");
    expect(blocks[1].elements.map((element: { action_id: string }) => element.action_id)).toEqual([COST_LIMIT_DISMISS_ACTION_ID]);
  });
});

describe("cost limit buttons", () => {
  it.each(["U_ADMIN", "U_NOBODY"])("refuses %s, who does not own the job, without changing or running anything", async (slackUser) => {
    mocks.stops.push(pendingStop());
    for (const action of [COST_LIMIT_RAISE_ACTION_ID, COST_LIMIT_ONCE_ACTION_ID, COST_LIMIT_DISMISS_ACTION_ID]) {
      await handleCostLimitAction(click(action, slackUser));
    }
    expect(mocks.stops[0].status).toBe("pending");
    expect(mocks.limitUpdates).toEqual([]);
    expect(mocks.runRecurringJob).not.toHaveBeenCalled();
    expect(posts("chat.postEphemeral")).toHaveLength(3);
    expect(posts("chat.update")).toHaveLength(0);
  });

  it("raises the limit by 30% for good, finishes the run and replaces the buttons, only once", async () => {
    mocks.stops.push(pendingStop());
    await handleCostLimitAction(click(COST_LIMIT_RAISE_ACTION_ID));
    await handleCostLimitAction(click(COST_LIMIT_ONCE_ACTION_ID));
    expect(mocks.stops[0].status).toBe("raised");
    expect(mocks.limitUpdates).toEqual([expect.objectContaining({ maxCostUsd: "1.30" })]);
    expect(mocks.runRecurringJob).toHaveBeenCalledOnce();
    expect(mocks.runRecurringJob).toHaveBeenCalledWith("job-1", "franek", { costLimitUsd: 1.3 });
    const [update] = posts("chat.update");
    expect(update).toMatchObject({ channel: "D1", ts: "600.1" });
    expect(JSON.stringify(update.blocks)).toContain("$1.30");
    expect(JSON.stringify(update.blocks)).not.toContain("actions");
  });

  it("finishes a task once without changing its stored limit", async () => {
    mocks.stops.push(pendingStop({ recurringReminderId: null, taskId: "task-1" }));
    await handleCostLimitAction(click(COST_LIMIT_ONCE_ACTION_ID));
    expect(mocks.limitUpdates).toEqual([]);
    expect(mocks.runTaskCheck).toHaveBeenCalledWith("task-1", { costLimitUsd: 1.3 });
  });

  it("leaves it without running anything", async () => {
    mocks.stops.push(pendingStop());
    await handleCostLimitAction(click(COST_LIMIT_DISMISS_ACTION_ID));
    expect(mocks.stops[0].status).toBe("left");
    expect(mocks.runRecurringJob).not.toHaveBeenCalled();
  });
});

describe("cost limit decided in chat", () => {
  it("tells only the owner about the stop in this thread, with the suggested amount", async () => {
    mocks.stops.push(pendingStop());
    const prompt = await pendingCostStopPrompt("D1:500.1", "franek");
    expect(prompt).toContain("weekly_report");
    expect(prompt).toContain("$1.30");
    expect(await pendingCostStopPrompt("D1:500.1", "admin")).toBe("");
    expect(await pendingCostStopPrompt("D1:other", "franek")).toBe("");
    mocks.stops[0].threadTs = null;
    expect(await pendingCostStopPrompt("D1:600.1", "franek")).toContain("weekly_report");
  });

  it("raises to any amount the owner names and finishes the run", async () => {
    mocks.stops.push(pendingStop());
    const result = await tool.execute({ decision: "raise", max_cost_usd: 5 }, toolCtx("franek"));
    expect(result).toContain("$5.00");
    expect(mocks.limitUpdates).toEqual([expect.objectContaining({ maxCostUsd: "5.00" })]);
    expect(mocks.runRecurringJob).toHaveBeenCalledWith("job-1", "franek", { costLimitUsd: 5 });
  });

  it("finishes once with the named amount without storing it", async () => {
    mocks.stops.push(pendingStop());
    await tool.execute({ decision: "once", max_cost_usd: 3 }, toolCtx("franek"));
    expect(mocks.limitUpdates).toEqual([]);
    expect(mocks.runRecurringJob).toHaveBeenCalledWith("job-1", "franek", { costLimitUsd: 3 });
  });

  it.each([
    ["admin", "slack"],
    ["natalia", "slack"],
    ["franek", "trigger"],
  ])("refuses %s in a %s run without touching the stop", async (userId, kind) => {
    mocks.stops.push(pendingStop());
    const result = await tool.execute({ decision: "raise", max_cost_usd: 50 }, toolCtx(userId, kind));
    expect(result).toMatch(/no run stopped|Only the job's owner/);
    expect(mocks.stops[0].status).toBe("pending");
    expect(mocks.limitUpdates).toEqual([]);
    expect(mocks.runRecurringJob).not.toHaveBeenCalled();
  });

  it("refuses when the stop's job changed owner", async () => {
    mocks.stops.push(pendingStop());
    mocks.budgeted = { limit: "1.00", ownerUserId: "natalia", label: "weekly_report" };
    expect(await tool.execute({ decision: "once" }, toolCtx("franek"))).toContain("no run stopped");
    expect(mocks.runRecurringJob).not.toHaveBeenCalled();
  });
});
