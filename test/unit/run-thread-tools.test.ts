import { beforeEach, describe, expect, it, vi } from "vitest";

type Claim = { id: number; fresh: boolean } | null;

const mocks = vi.hoisted(() => ({
  runThread: vi.fn(async (_runId: string): Promise<string | null> => null),
  registerRunThread: vi.fn(async () => {}),
  addPendingBinding: vi.fn(async () => {}),
  bindRunRecords: vi.fn(async () => {}),
  claimProactivePost: vi.fn(async (): Promise<Claim> => ({ id: 1, fresh: true })),
  releaseProactivePost: vi.fn(async (_claim: Claim) => {}),
  enqueue: vi.fn(async (_kind: string, args: Record<string, string>) => ({ job: { id: 99, args } })),
  createTask: vi.fn(async (input: Record<string, unknown>) => ({ id: "task-1", nextCheckAt: null, checkEveryMinutes: 60, ...input })),
  requestCapability: vi.fn(
    async (
      _input: Record<string, unknown>,
    ): Promise<{ ok: true; elsewhere: boolean; request: { threadTs: string } } | { ok: false; error: string }> => ({
      ok: true,
      elsewhere: false,
      request: { threadTs: "300.1" },
    }),
  ),
  sendDm: vi.fn(async (_input: Record<string, unknown>) => ({ ok: true as const, ts: "400.1" })),
}));

vi.mock("../../lib/proactive.ts", () => ({ runThread: mocks.runThread, registerRunThread: mocks.registerRunThread }));
vi.mock("../../lib/proactive-bindings.ts", () => ({
  addPendingBinding: mocks.addPendingBinding,
  bindRunRecords: mocks.bindRunRecords,
  pendingOrigin: (runId: string) => `pending:${runId}`,
}));
vi.mock("../../lib/tasks/dms.ts", () => ({
  dmRefusal: vi.fn(async () => null),
  sendDm: mocks.sendDm,
}));
vi.mock("../../lib/proactive-limits.ts", () => ({
  claimProactivePost: mocks.claimProactivePost,
  releaseProactivePost: mocks.releaseProactivePost,
}));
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
vi.mock("../../lib/accounts.ts", () => ({
  getUser: vi.fn(async (id: string) => ({ id, slackId: "U1", name: "Franek", slackDmChannelId: "D1" })),
  getUserBySlackId: vi.fn(async (slackId: string) => ({ id: "u2", slackId, name: "Konrad", slackDmChannelId: "D2" })),
}));
vi.mock("../../lib/secrets.ts", () => ({
  runWithSecrets: (_use: unknown, input: unknown, run: (resolved: unknown) => Promise<unknown>) => run(input),
}));

type Tool = { execute: (input: unknown, ctx: unknown) => Promise<string> };
const createTask = (await import("../../agent/tools/create-task.ts")).default as unknown as Tool;
const requestCapability = (await import("../../agent/tools/request-capability.ts")).default as unknown as Tool;
const followup = (await import("../../agent/tools/schedule-followup-check.ts")).default as unknown as Tool;
const sendDmTool = (await import("../../agent/tools/send-dm.ts")).default as unknown as Tool;
const { conversationThread } = await import("../../agent/lib/run-thread.ts");
const { toolCtx } = await import("../../lib/agent/context.ts");

const PROACTIVE = { proactive: "1", proactiveKey: "recurring:r1", proactiveTitleSource: "[Recurring Reminder: usage]\n\nCheck limits" };
const RUN = { key: "recurring:r1", titleSource: PROACTIVE.proactiveTitleSource, titleInOwnLanguage: false, capped: true };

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
const capabilityInput = {
  title: "Usage API",
  description: "d",
  reason: "r",
  message: "m",
  approve_label: "Tak",
  reject_label: "Nie",
  checked_open_pulls: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.runThread.mockResolvedValue(null);
  mocks.claimProactivePost.mockResolvedValue({ id: 1, fresh: true });
});

describe("conversationThread", () => {
  it("uses the current thread of a conversation", async () => {
    const run = ctx({ kind: "slack", threadTs: "5.1" });
    expect(await conversationThread(toolCtx(run), run as never)).toEqual({ kind: "thread", channelId: "D1", threadTs: "5.1" });
  });

  it("is pending in a run Manfrod started that has no thread yet, and never posts", async () => {
    const run = lazyRun();
    expect(await conversationThread(toolCtx(run), run as never)).toEqual({
      kind: "pending",
      channelId: "D1",
      runId: "s1:turn-1",
      run: RUN,
    });
    expect(mocks.registerRunThread).not.toHaveBeenCalled();
  });

  it("uses the thread the run already has", async () => {
    mocks.runThread.mockResolvedValueOnce("300.1");
    const run = lazyRun();
    expect(await conversationThread(toolCtx(run), run as never)).toEqual({ kind: "thread", channelId: "D1", threadTs: "300.1" });
  });

  it("refuses outside a conversation", async () => {
    const run = ctx({ kind: "slack", channelId: "" });
    expect((await conversationThread(toolCtx(run), run as never)).kind).toBe("none");
  });
});

describe("thread-bound tools in a run Manfrod started", () => {
  it("create-task creates a thread-less task bound to the run and says so", async () => {
    const result = await createTask.execute(taskInput(), lazyRun());
    expect(result).toContain("attached to this conversation");
    expect(mocks.createTask).toHaveBeenCalledWith(expect.objectContaining({ channelId: "D1", threadTs: null }));
    expect(mocks.addPendingBinding).toHaveBeenCalledWith("s1:turn-1", { taskId: "task-1" });
  });

  it("create-task attaches to the conversation's thread directly in a non-slack run when there is one", async () => {
    await createTask.execute(taskInput(), ctx({ kind: "trigger", threadTs: "5.1" }));
    expect(mocks.createTask).toHaveBeenCalledWith(expect.objectContaining({ channelId: "D1", threadTs: "5.1" }));
    expect(mocks.addPendingBinding).not.toHaveBeenCalled();
  });

  it("create-task refuses direct creation in a live slack chat and points to propose-job", async () => {
    const result = await createTask.execute(taskInput(), ctx({ kind: "slack", threadTs: "5.1" }));
    expect(result).toContain("propose-job");
    expect(mocks.createTask).not.toHaveBeenCalled();
  });

  it("schedule-followup-check keeps the follow-up pending on the run", async () => {
    const result = await followup.execute({ instructions: "check again", at: future }, lazyRun());
    expect(result).toContain("attached to this conversation");
    expect(mocks.enqueue.mock.calls[0][1]).toMatchObject({ dm_channel_id: "D1" });
    expect(mocks.enqueue.mock.calls[0][1].dm_thread_ts).toBeUndefined();
    expect(mocks.addPendingBinding).toHaveBeenCalledWith("s1:turn-1", { jobId: 99 });
  });

  it("schedule-followup-check carries the recurring job it was scheduled from", async () => {
    await followup.execute({ instructions: "check again", at: future }, ctx({ kind: "trigger", ...PROACTIVE, recurringReminderId: "r1" }));
    expect(mocks.enqueue.mock.calls[0][1]).toMatchObject({ job_reminder_id: "r1" });
    expect(mocks.enqueue.mock.calls[0][1].recurring_reminder_id).toBeUndefined();
  });

  it("schedule-followup-check uses a conversation's thread", async () => {
    await followup.execute({ instructions: "check again", at: future }, ctx({ kind: "slack", threadTs: "5.1" }));
    expect(mocks.enqueue.mock.calls[0][1]).toMatchObject({ dm_channel_id: "D1", dm_thread_ts: "5.1" });
    expect(mocks.addPendingBinding).not.toHaveBeenCalled();
  });

  it("send-dm tags a pending origin in a lazy proactive run and binds directly in an existing thread", async () => {
    await sendDmTool.execute({ recipient: "U2", text: "ile %?" }, lazyRun());
    expect(mocks.sendDm).toHaveBeenCalledWith(expect.objectContaining({ origin: { channelId: "D1", threadTs: "pending:s1:turn-1" } }));
    await sendDmTool.execute({ recipient: "U2", text: "ile %?" }, ctx({ kind: "slack", threadTs: "5.1" }));
    expect(mocks.sendDm).toHaveBeenLastCalledWith(expect.objectContaining({ origin: { channelId: "D1", threadTs: "5.1" } }));
  });

  it("request-capability posts its card as the thread's first message and records it as the run's thread", async () => {
    const result = await requestCapability.execute(capabilityInput, lazyRun());
    expect(result).toContain("Posted the request here");
    expect(mocks.requestCapability).toHaveBeenCalledWith(expect.objectContaining({ channelId: "D1", threadTs: null }));
    expect(mocks.claimProactivePost).toHaveBeenCalledWith({ channelId: "D1", key: "recurring:r1", kind: "trigger", runId: "s1:turn-1" });
    expect(mocks.registerRunThread).toHaveBeenCalledWith("D1", "300.1", RUN, "s1:turn-1");
    expect(mocks.bindRunRecords).toHaveBeenCalledWith("s1:turn-1", "recurring:r1", "D1", "300.1");
  });

  it("request-capability refuses over budget without posting", async () => {
    mocks.claimProactivePost.mockResolvedValueOnce(null);
    expect(await requestCapability.execute(capabilityInput, lazyRun())).toContain("too many messages");
    expect(mocks.requestCapability).not.toHaveBeenCalled();
  });

  it("request-capability releases the claim when the card went to the admins' channel or failed", async () => {
    mocks.requestCapability.mockResolvedValueOnce({ ok: true, elsewhere: true, request: { threadTs: "1.1" } });
    await requestCapability.execute(capabilityInput, lazyRun());
    mocks.requestCapability.mockResolvedValueOnce({ ok: false, error: "channel_not_found" });
    await requestCapability.execute(capabilityInput, lazyRun());
    expect(mocks.releaseProactivePost).toHaveBeenCalledTimes(2);
    expect(mocks.registerRunThread).not.toHaveBeenCalled();
  });
});

function taskInput() {
  return { title: "Limity AI", goal: "g", success_criteria: "s", check_every_minutes: 60 };
}
