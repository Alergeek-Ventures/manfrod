import { beforeEach, describe, expect, it, vi } from "vitest";

type Claim = { id: number; fresh: boolean } | null;

const mocks = vi.hoisted(() => ({
  post: vi.fn(async (_endpoint: string, _body: Record<string, unknown>) => ({ ok: true as const, body: { ts: "900.1" } })),
  setTitle: vi.fn(async () => ({ ok: true as const, body: {} })),
  claimProactivePost: vi.fn(async (_post: { channelId: string; key: string | null; kind: string; runId: string }): Promise<Claim> => ({
    id: 1,
    fresh: true,
  })),
  releaseProactivePost: vi.fn(async (_claim: Claim) => {}),
  openProactiveThread: vi.fn(async (_channel: string, _run: unknown, _content: string, _runId?: string | null) => ({
    ok: true as const,
    threadTs: "111.1",
  })),
  runThread: vi.fn(async (_runId: string): Promise<string | null> => null),
  touchProactiveThread: vi.fn(async () => {}),
  discardProactiveThread: vi.fn(async () => {}),
  recordProactiveReply: vi.fn(async () => {}),
  persistAssistantMessage: vi.fn(async () => {}),
  broadcast: vi.fn(async () => {}),
  emit: vi.fn(),
  bindRunRecords: vi.fn(async (_runId: string, _key: string | null, _channel: string, _threadTs: string) => {}),
}));

vi.mock("../../lib/slack/api.ts", () => ({
  post: mocks.post,
  setTitle: mocks.setTitle,
  setStatus: vi.fn(async () => ({ ok: true, body: {} })),
  startStream: vi.fn(async () => "stream.1"),
  appendStream: vi.fn(async () => ({ ok: true, body: {} })),
  stopStream: vi.fn(async () => ({ ok: true, body: {} })),
  deleteMessage: vi.fn(async () => ({ ok: true, body: {} })),
  getChannelInfo: vi.fn(async () => null),
  getPermalink: vi.fn(async () => null),
}));
vi.mock("../../lib/proactive.ts", () => ({
  isUntitledProactiveThread: vi.fn(async () => false),
  markProactiveThreadTitled: vi.fn(async () => {}),
  openProactiveThread: mocks.openProactiveThread,
  runThread: mocks.runThread,
  touchProactiveThread: mocks.touchProactiveThread,
  discardProactiveThread: mocks.discardProactiveThread,
}));
vi.mock("../../lib/proactive-limits.ts", () => ({
  claimProactivePost: mocks.claimProactivePost,
  releaseProactivePost: mocks.releaseProactivePost,
}));
vi.mock("../../lib/proactive-bindings.ts", () => ({ bindRunRecords: mocks.bindRunRecords }));
vi.mock("../../lib/agent/assistant-message.ts", () => ({
  recordProactiveReply: mocks.recordProactiveReply,
  persistAssistantMessage: mocks.persistAssistantMessage,
}));
vi.mock("../../lib/events/index.ts", () => ({ broadcast: mocks.broadcast, emit: mocks.emit }));
vi.mock("../../lib/agent-settings.ts", () => ({ channelLanguage: async () => ({ code: "pl", name: "Polish" }) }));
vi.mock("../../lib/agent/titles.ts", () => ({ threadTitle: async () => "Tytuł", planTitle: async () => "Plan" }));
vi.mock("../../lib/slack/routing.ts", () => ({ lastUserContent: () => null }));

const { manfrodRenderer } = await import("../../lib/slack/renderer.ts");
const { getStream } = await import("../../lib/slack/stream.ts");
const { isProactiveTurnActive } = await import("../../lib/agent/turns.ts");
const audit = (await import("../../agent/hooks/audit.ts")).default as unknown as {
  events: Record<string, (event: unknown, ctx: unknown) => Promise<void>>;
};

type Handler = (data: unknown, channel: unknown, ctx: unknown, next: () => Promise<void>) => Promise<void>;
const handler = (name: string) => (manfrodRenderer.events as Record<string, Handler>)[name];

const PROACTIVE = { proactive: "1", proactiveKey: "recurring:r1", proactiveTitleSource: "[Recurring Reminder: usage]" };
const RUN_ID = "s1:turn-1";

function contextFor(attributes: Record<string, string>) {
  return {
    session: {
      id: "s1",
      turn: { id: "turn-1", sequence: 1 },
      auth: {
        current: { principalId: "u1", attributes: { userId: "u1", slackUserId: "U1", channelId: "D1", ...attributes } },
        initiator: null,
      },
    },
  };
}

function setup(attributes: Record<string, string>, threadTs: string | null = null) {
  const alias = vi.fn();
  const channel = { state: { channelId: "D1", threadTs } as Record<string, unknown>, continuation: { token: "D1:uuid", alias } };
  const ctx = contextFor(attributes);
  const next = vi.fn(async () => {});
  const emit = (name: string, data: unknown) => handler(name)(data, channel, ctx, next);
  const emitSessionFailed = () =>
    (handler("session.failed") as unknown as (d: unknown, c: unknown, n: () => Promise<void>) => Promise<void>)({}, channel, next);
  return { channel, alias, next, emit, emitSessionFailed, ctx };
}

const toolAction = { callId: "c1", toolName: "list-reminders", input: {} };
const noReplyAction = { callId: "c2", toolName: "no-reply", input: {} };
const postsTo = (channel: string) =>
  mocks.post.mock.calls.filter(([endpoint, body]) => endpoint === "chat.postMessage" && body.channel === channel);
const final = (message: string) => ({ turnId: "turn-1", finishReason: "stop", message });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.claimProactivePost.mockResolvedValue({ id: 1, fresh: true });
  mocks.runThread.mockResolvedValue(null);
});

describe("a run Manfrod starts on its own", () => {
  it("posts nothing and opens no thread when it ends with no-reply", async () => {
    const { emit, next } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("turn.started", { turnId: "turn-1" });
    await emit("message.appended", { turnId: "turn-1", messageDelta: "Sprawdzam limity" });
    await emit("actions.requested", { turnId: "turn-1", stepIndex: 0, actions: [toolAction] });
    await emit("action.result", { turnId: "turn-1", result: { callId: "c1", toolName: "list-reminders", output: "ok" } });
    await emit("message.completed", { turnId: "turn-1", finishReason: "tool-calls", message: "Sprawdzam limity" });
    await emit("actions.requested", { turnId: "turn-1", stepIndex: 1, actions: [noReplyAction] });
    await emit("message.completed", { turnId: "turn-1", finishReason: "tool-calls", message: "" });
    await emit("turn.completed", { turnId: "turn-1" });
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.openProactiveThread).not.toHaveBeenCalled();
    expect(mocks.claimProactivePost).not.toHaveBeenCalled();
    expect(mocks.recordProactiveReply).not.toHaveBeenCalled();
    expect(getStream("D1", "")).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("binds the run's pending task and follow-up to the thread its reply opens", async () => {
    const { emit } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("message.completed", final("Raport"));
    expect(mocks.bindRunRecords).toHaveBeenCalledWith(RUN_ID, "recurring:r1", "D1", "111.1");
  });

  it("binds nothing when the reply could not be posted", async () => {
    mocks.post.mockResolvedValue({ ok: false, error: "channel_not_found" } as never);
    const { emit } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("message.completed", final("Raport"));
    expect(mocks.bindRunRecords).not.toHaveBeenCalled();
    mocks.post.mockReset();
    mocks.post.mockResolvedValue({ ok: true, body: { ts: "900.1" } });
  });

  it("posts the reply of a check of a task that has no thread yet", async () => {
    const { emit } = setup({ kind: "task", taskId: "t1", proactive: "1", proactiveKey: "task:t1", proactiveUncapped: "1" });
    await emit("message.completed", final("Marek odpowiedział"));
    expect(postsTo("D1").map(([, body]) => body.thread_ts)).toEqual(["111.1"]);
    expect(mocks.bindRunRecords).toHaveBeenCalledWith(RUN_ID, "task:t1", "D1", "111.1");
  });

  it("keeps the final reply of a check in the task's own thread out of Slack", async () => {
    const { emit } = setup({ kind: "task", taskId: "t1", threadTs: "5.1" }, "5.1");
    await emit("message.completed", final("Nic nowego"));
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("posts nothing for an empty final reply", async () => {
    const { emit } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("message.completed", final("  "));
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.openProactiveThread).not.toHaveBeenCalled();
  });

  it("opens one thread with the first real reply, posts into it and routes replies there", async () => {
    const { emit, channel, alias } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("message.completed", final("Limit Claude resetuje się jutro o 9:00."));
    expect(mocks.claimProactivePost).toHaveBeenCalledWith({ channelId: "D1", key: "recurring:r1", kind: "trigger", runId: RUN_ID });
    expect(mocks.openProactiveThread).toHaveBeenCalledOnce();
    expect(mocks.openProactiveThread.mock.calls[0][1]).toEqual({
      key: "recurring:r1",
      titleSource: "[Recurring Reminder: usage]",
      titleInOwnLanguage: false,
      capped: true,
    });
    expect(mocks.openProactiveThread.mock.calls[0][3]).toBe(RUN_ID);
    const posts = postsTo("D1");
    expect(posts).toHaveLength(1);
    expect(posts[0][1].thread_ts).toBe("111.1");
    expect(channel.state.threadTs).toBe("111.1");
    expect(alias).toHaveBeenCalledWith("D1:111.1");
    expect(mocks.recordProactiveReply).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "u1" }),
      "D1:111.1",
      "Limit Claude resetuje się jutro o 9:00.",
    );
    expect(mocks.releaseProactivePost).not.toHaveBeenCalled();
  });

  it("continues in the job's existing thread instead of opening a new one", async () => {
    const { emit, alias } = setup({ kind: "trigger", threadTs: "50.1", ...PROACTIVE }, "50.1");
    await emit("message.completed", final("Limit resetuje się za godzinę."));
    expect(mocks.openProactiveThread).not.toHaveBeenCalled();
    expect(postsTo("D1").map(([, body]) => body.thread_ts)).toEqual(["50.1"]);
    expect(mocks.touchProactiveThread).toHaveBeenCalledWith("D1", "50.1");
    expect(alias).not.toHaveBeenCalled();
    expect(mocks.recordProactiveReply).toHaveBeenCalledWith(expect.anything(), "D1:50.1", "Limit resetuje się za godzinę.");
  });

  it("opens a new thread when the job's old thread is gone", async () => {
    mocks.post
      .mockResolvedValueOnce({ ok: false, error: "thread_not_found" } as never)
      .mockResolvedValueOnce({ ok: false, error: "thread_not_found" } as never);
    const { emit } = setup({ kind: "trigger", threadTs: "50.1", ...PROACTIVE }, "50.1");
    await emit("message.completed", final("Limit resetuje się za godzinę."));
    expect(mocks.openProactiveThread).toHaveBeenCalledOnce();
    expect(postsTo("D1").map(([, body]) => body.thread_ts)).toEqual(["50.1", "50.1", "111.1"]);
    expect(mocks.claimProactivePost).toHaveBeenCalledOnce();
  });

  it("retries a refused rich reply as plain text in the same thread", async () => {
    mocks.post.mockResolvedValueOnce({ ok: false, error: "invalid_blocks" } as never);
    const { emit } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("message.completed", final("**Raport**\n\n| a | b |\n|---|---|\n| 1 | 2 |"));
    const posts = postsTo("D1");
    expect(posts.map(([, body]) => body.thread_ts)).toEqual(["111.1", "111.1"]);
    expect(posts[1][1].blocks).toBeUndefined();
    expect(mocks.discardProactiveThread).not.toHaveBeenCalled();
    expect(mocks.recordProactiveReply).toHaveBeenCalledOnce();
  });

  it("truncates a plain-text retry that is too long for Slack", async () => {
    mocks.post.mockResolvedValueOnce({ ok: false, error: "msg_too_long" } as never);
    const { emit } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("message.completed", final("x".repeat(50_000)));
    const text = postsTo("D1")[1][1].text as string;
    expect(text.length).toBe(39_000);
    expect(text.endsWith("…")).toBe(true);
  });

  it("removes the empty titled thread and releases the budget when the reply can't be posted at all", async () => {
    mocks.post.mockResolvedValue({ ok: false, error: "channel_not_found" } as never);
    const { emit, channel, alias } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("message.completed", final("Raport"));
    expect(mocks.discardProactiveThread).toHaveBeenCalledWith("D1", "111.1");
    expect(mocks.releaseProactivePost).toHaveBeenCalledWith({ id: 1, fresh: true });
    expect(mocks.recordProactiveReply).not.toHaveBeenCalled();
    expect(channel.state.threadTs).toBeNull();
    expect(alias).not.toHaveBeenCalled();
    mocks.post.mockReset();
    mocks.post.mockResolvedValue({ ok: true, body: { ts: "900.1" } });
  });

  it("releases the budget when the thread can't be opened", async () => {
    mocks.openProactiveThread.mockResolvedValueOnce({ ok: false, error: "channel_not_found" } as never);
    const { emit } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("message.completed", final("Raport"));
    expect(mocks.releaseProactivePost).toHaveBeenCalledWith({ id: 1, fresh: true });
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("drops the reply and opens nothing when the recipient's budget is spent", async () => {
    mocks.claimProactivePost.mockResolvedValue(null);
    const { emit, channel } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("message.completed", final("Kolejny raport"));
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.openProactiveThread).not.toHaveBeenCalled();
    expect(mocks.recordProactiveReply).not.toHaveBeenCalled();
    expect(channel.state.threadTs).toBeNull();
  });

  it("never budgets a reminder or follow-up the person asked for", async () => {
    mocks.claimProactivePost.mockResolvedValue(null);
    const { emit } = setup({ kind: "trigger", proactive: "1", proactiveKey: "trigger:t1", proactiveUncapped: "1" });
    await emit("message.completed", final("Czas na przerwę"));
    expect(mocks.claimProactivePost).not.toHaveBeenCalled();
    expect(postsTo("D1").map(([, body]) => body.thread_ts)).toEqual(["111.1"]);
  });

  it("adopts the thread a tool started with its card mid-run, so the reply and the person's answers land there", async () => {
    mocks.runThread.mockResolvedValue("77.1");
    const { emit, channel, alias } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("turn.started", { turnId: "turn-1" });
    await emit("action.result", { turnId: "turn-1", result: { callId: "c1", toolName: "create-task", output: "ok" } });
    expect(channel.state.threadTs).toBe("77.1");
    expect(alias).toHaveBeenCalledWith("D1:77.1");
    expect(isProactiveTurnActive("D1:77.1")).toBe(true);
    await emit("message.completed", final("Założyłem zadanie"));
    expect(mocks.openProactiveThread).not.toHaveBeenCalled();
    expect(postsTo("D1").map(([, body]) => body.thread_ts)).toEqual(["77.1"]);
    await emit("turn.completed", { turnId: "turn-1" });
    expect(isProactiveTurnActive("D1:77.1")).toBe(false);
  });

  it("aliases and binds to a card thread even when the run ends with no-reply", async () => {
    mocks.runThread.mockResolvedValue("78.1");
    const { emit, alias } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("turn.completed", { turnId: "turn-1" });
    expect(alias).toHaveBeenCalledWith("D1:78.1");
    expect(mocks.bindRunRecords).toHaveBeenCalledWith(RUN_ID, "recurring:r1", "D1", "78.1");
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("posts a background routine's reply as plain text without feedback buttons", async () => {
    const { emit } = setup({ kind: "skill_user", proactive: "1", proactiveKey: "skill:firmowid-session-check" });
    await emit("message.completed", final("Sesja trwa od 9:00"));
    const [, body] = postsTo("D1")[0];
    expect(body.thread_ts).toBe("111.1");
    expect(body.blocks).toBeUndefined();
  });

  it("posts no error notice when the budget check itself fails", async () => {
    mocks.claimProactivePost.mockRejectedValueOnce(new Error("db down"));
    const { emit } = setup({ kind: "trigger", ...PROACTIVE });
    await expect(emit("message.completed", final("Raport"))).resolves.toBeUndefined();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("keeps a failed run and a failed session out of the DM", async () => {
    const { emit, emitSessionFailed, next } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("turn.started", { turnId: "turn-1" });
    await emit("turn.failed", { turnId: "turn-1", code: "x", message: "boom" });
    await emitSessionFailed();
    expect(next).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("is not persisted or broadcast by the audit hook, only by the renderer after a post", async () => {
    const ctx = contextFor({ kind: "trigger", threadTs: "50.1", ...PROACTIVE });
    await audit.events["message.completed"]({ data: { finishReason: "stop", message: "Raport" } }, ctx);
    expect(mocks.persistAssistantMessage).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });
});

describe("a reply to a person", () => {
  it("is never counted against the budget", async () => {
    mocks.claimProactivePost.mockResolvedValue(null);
    const { emit } = setup({ kind: "slack", threadTs: "111.1", messageTs: "112.1" }, "111.1");
    await emit("message.completed", final("Jasne, sprawdzę."));
    expect(mocks.claimProactivePost).not.toHaveBeenCalled();
    expect(mocks.openProactiveThread).not.toHaveBeenCalled();
    expect(postsTo("D1").map(([, body]) => body.thread_ts)).toEqual(["111.1"]);
  });

  it("is persisted by the audit hook as before", async () => {
    const ctx = contextFor({ kind: "slack", threadTs: "111.1", messageTs: "112.1" });
    await audit.events["message.completed"]({ data: { finishReason: "stop", message: "Jasne" } }, ctx);
    expect(mocks.persistAssistantMessage).toHaveBeenCalledWith(expect.anything(), "D1:111.1", "Jasne");
    expect(mocks.broadcast).toHaveBeenCalledWith("responding", expect.anything());
  });

  it("still shows the error notice for a failed turn or session", async () => {
    const { emit, emitSessionFailed, next } = setup({ kind: "slack", threadTs: "111.1", messageTs: "112.1" }, "111.1");
    await emit("turn.started", { turnId: "t2" });
    await emit("turn.failed", { turnId: "t2", code: "x", message: "boom" });
    await emitSessionFailed();
    expect(next).toHaveBeenCalledTimes(3);
  });
});

describe("progress steps of tools with private job data", () => {
  it.each(["propose-job", "update-job-proposal", "upsert-job-record", "log-job-event", "list-job-events", "create-task"])(
    "%s shows neither its arguments nor its result",
    async (toolName) => {
      const { emit } = setup({ kind: "slack", threadTs: "5.1" }, "5.1");
      const action = { callId: `p-${toolName}`, toolName, input: { title: "Tajny raport" } };
      const presentation = { [action.callId]: { label: "Tajny raport" } };
      await emit("turn.started", { turnId: "turn-1" });
      await emit("message.appended", { turnId: "turn-1", messageDelta: "Ok" });
      const stream = getStream("D1", "5.1")!;
      const task = vi.spyOn(stream, "task");
      await emit("actions.requested", { turnId: "turn-1", stepIndex: 0, actions: [action], presentation });
      await emit("action.result", { turnId: "turn-1", result: { ...action, output: "Tajny raport" }, presentation });
      expect(task).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(task.mock.calls)).not.toContain("Tajny");
    },
  );

  it("keeps their arguments and results out of the event log", async () => {
    const { ctx } = setup({ kind: "slack", threadTs: "5.1" }, "5.1");
    const action = { callId: "a1", toolName: "propose-job", input: { title: "Tajny raport" } };
    await audit.events["actions.requested"]({ data: { actions: [action] } }, ctx);
    await audit.events["action.result"]({ data: { result: { ...action, output: "Tajny raport" } } }, ctx);
    expect(mocks.emit).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(mocks.emit.mock.calls)).not.toContain("Tajny");
  });
});
