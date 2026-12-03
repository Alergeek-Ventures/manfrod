import { beforeEach, describe, expect, it, vi } from "vitest";

type Opened = { ok: true; threadTs: string } | { ok: false; error: string };

const mocks = vi.hoisted(() => ({
  ensureRunThread: vi.fn(async (_input: Record<string, unknown>): Promise<Opened> => ({ ok: true, threadTs: "77.1" })),
  enqueue: vi.fn(async (_kind: string, args: Record<string, string>) => ({ job: { id: 99, args } })),
  createTask: vi.fn(async (input: Record<string, unknown>) => ({ id: "task-1", nextCheckAt: null, checkEveryMinutes: 60, ...input })),
  requestCapability: vi.fn(async (_input: Record<string, unknown>) => ({ ok: true as const, elsewhere: false })),
}));

vi.mock("../../lib/proactive.ts", () => ({ ensureRunThread: mocks.ensureRunThread }));
vi.mock("../../lib/jobs/index.ts", () => ({ enqueue: mocks.enqueue }));
vi.mock("../../lib/tasks/index.ts", () => ({
  createTask: mocks.createTask,
  getTask: vi.fn(async () => null),
  canManage: vi.fn(async () => true),
  MIN_CHECK_MINUTES: 15,
  MAX_CHECK_MINUTES: 10_080,
}));
vi.mock("../../lib/tasks/capabilities.ts", () => ({ requestCapability: mocks.requestCapability }));
vi.mock("../../lib/self-modify-pulls.ts", () => ({
  openProposals: vi.fn(async () => []),
  capabilityGate: () => ({ ok: true, extend: null }),
}));
vi.mock("../../lib/accounts.ts", () => ({ getUser: vi.fn(async (id: string) => ({ id, slackId: "U1", name: "Franek" })) }));
vi.mock("../../lib/secrets.ts", () => ({
  runWithSecrets: (_use: unknown, input: unknown, run: (resolved: unknown) => Promise<unknown>) => run(input),
}));

type Tool = { execute: (input: unknown, ctx: unknown) => Promise<string> };
const createTask = (await import("../../agent/tools/create-task.ts")).default as unknown as Tool;
const requestCapability = (await import("../../agent/tools/request-capability.ts")).default as unknown as Tool;
const followup = (await import("../../agent/tools/schedule-followup-check.ts")).default as unknown as Tool;
const { conversationThread } = await import("../../agent/lib/run-thread.ts");
const { toolCtx } = await import("../../lib/agent/context.ts");

const PROACTIVE = { proactive: "1", proactiveKey: "recurring:r1", proactiveTitleSource: "[Recurring Reminder: usage]\n\nCheck limits" };

const ctx = (attributes: Record<string, string>) => ({
  toolName: "create-task",
  session: {
    id: "s1",
    turn: { id: "turn-1", sequence: 1 },
    auth: {
      current: {
        principalId: "u1",
        attributes: {
          userId: "u1",
          slackUserId: "U1",
          channelId: "D1",
          readableLevels: ["internal"],
          writeAccess: ["internal"],
          ...attributes,
        },
      },
      initiator: null,
    },
  },
});

const lazyRun = () => ctx({ kind: "trigger", ...PROACTIVE });
const future = new Date(Date.now() + 3_600_000).toISOString();

beforeEach(() => {
  vi.clearAllMocks();
  mocks.ensureRunThread.mockResolvedValue({ ok: true, threadTs: "77.1" });
});

describe("conversationThread", () => {
  it("uses the current thread and never opens one for a conversation", async () => {
    const run = ctx({ kind: "slack", threadTs: "5.1" });
    expect(await conversationThread(toolCtx(run), run as never, "x")).toEqual({ ok: true, channelId: "D1", threadTs: "5.1" });
    expect(mocks.ensureRunThread).not.toHaveBeenCalled();
  });

  it("opens the run's DM thread on demand in a run Manfrod started", async () => {
    const run = lazyRun();
    expect(await conversationThread(toolCtx(run), run as never, "Task title")).toEqual({ ok: true, channelId: "D1", threadTs: "77.1" });
    expect(mocks.ensureRunThread).toHaveBeenCalledWith({
      channel: "D1",
      runId: "s1:turn-1",
      run: { key: "recurring:r1", titleSource: PROACTIVE.proactiveTitleSource, titleInOwnLanguage: false, capped: true },
      kind: "trigger",
      fallbackTitle: "Task title",
    });
  });

  it("refuses outside a conversation and outside a run Manfrod started", async () => {
    const run = ctx({ kind: "slack", channelId: "" });
    expect((await conversationThread(toolCtx(run), run as never, "x")).ok).toBe(false);
    expect(mocks.ensureRunThread).not.toHaveBeenCalled();
  });

  it("passes the budget refusal on to the tool", async () => {
    mocks.ensureRunThread.mockResolvedValueOnce({ ok: false, error: "the person already got too many messages you started on your own" });
    const run = lazyRun();
    const thread = await conversationThread(toolCtx(run), run as never, "x");
    expect(thread).toEqual({ ok: false, error: expect.stringContaining("too many messages") });
  });
});

describe("thread-bound tools in a run Manfrod started", () => {
  it("create-task attaches the task to the run's DM thread", async () => {
    const result = await createTask.execute({ title: "Limity AI", goal: "g", success_criteria: "s", check_every_minutes: 60 }, lazyRun());
    expect(result).toContain("Task task-1 created");
    expect(mocks.createTask).toHaveBeenCalledWith(expect.objectContaining({ channelId: "D1", threadTs: "77.1" }));
    expect(mocks.ensureRunThread.mock.calls[0][0].fallbackTitle).toBe("Limity AI");
  });

  it("create-task refuses when the thread can't be opened", async () => {
    mocks.ensureRunThread.mockResolvedValueOnce({ ok: false, error: "budget" });
    const result = await createTask.execute({ title: "t", goal: "g", success_criteria: "s", check_every_minutes: 60 }, lazyRun());
    expect(result).toContain("There is no Slack conversation to attach the task to");
    expect(mocks.createTask).not.toHaveBeenCalled();
  });

  it("request-capability posts its buttons in the run's DM thread", async () => {
    const result = await requestCapability.execute(
      {
        title: "Usage API",
        description: "d",
        reason: "r",
        message: "m",
        approve_label: "Tak",
        reject_label: "Nie",
        checked_open_pulls: true,
      },
      lazyRun(),
    );
    expect(result).toContain("Posted the request here");
    expect(mocks.requestCapability).toHaveBeenCalledWith(expect.objectContaining({ channelId: "D1", threadTs: "77.1" }));
  });

  it("schedule-followup-check keeps the follow-up in the run's DM thread", async () => {
    await followup.execute({ instructions: "check again", at: future }, lazyRun());
    expect(mocks.enqueue.mock.calls[0][1]).toMatchObject({ dm_channel_id: "D1", dm_thread_ts: "77.1" });
  });

  it("schedule-followup-check does not open a thread for a conversation that has one", async () => {
    await followup.execute({ instructions: "check again", at: future }, ctx({ kind: "slack", threadTs: "5.1" }));
    expect(mocks.enqueue.mock.calls[0][1]).toMatchObject({ dm_channel_id: "D1", dm_thread_ts: "5.1" });
    expect(mocks.ensureRunThread).not.toHaveBeenCalled();
  });
});
