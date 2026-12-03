import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  post: vi.fn(async (_endpoint: string, _body: Record<string, unknown>) => ({ ok: true as const, body: { ts: "900.1" } })),
  setTitle: vi.fn(async () => ({ ok: true as const, body: {} })),
  claimProactivePost: vi.fn(async (_post: { channelId: string; key: string | null; kind: string }) => true),
  openProactiveThread: vi.fn(async (_channel: string, _run: unknown, _content: string) => ({ ok: true as const, threadTs: "111.1" })),
  touchProactiveThread: vi.fn(async () => {}),
  persistAssistantMessage: vi.fn(async () => {}),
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
  touchProactiveThread: mocks.touchProactiveThread,
}));
vi.mock("../../lib/proactive-limits.ts", () => ({ claimProactivePost: mocks.claimProactivePost }));
vi.mock("../../lib/agent/assistant-message.ts", () => ({ persistAssistantMessage: mocks.persistAssistantMessage }));
vi.mock("../../lib/agent-settings.ts", () => ({ channelLanguage: async () => ({ code: "pl", name: "Polish" }) }));
vi.mock("../../lib/agent/titles.ts", () => ({ threadTitle: async () => "Tytuł", planTitle: async () => "Plan" }));
vi.mock("../../lib/slack/routing.ts", () => ({ lastUserContent: () => null }));

const { manfrodRenderer } = await import("../../lib/slack/renderer.ts");
const { getStream } = await import("../../lib/slack/stream.ts");

type Handler = (data: unknown, channel: unknown, ctx: unknown, next: () => Promise<void>) => Promise<void>;
const handler = (name: string) => (manfrodRenderer.events as Record<string, Handler>)[name];

const PROACTIVE = { proactive: "1", proactiveKey: "recurring:r1", proactiveTitleSource: "[Recurring Reminder: usage]" };

function setup(attributes: Record<string, string>, threadTs: string | null = null) {
  const alias = vi.fn();
  const channel = { state: { channelId: "D1", threadTs }, continuation: { token: "D1:uuid", alias } };
  const ctx = {
    session: {
      id: "s1",
      auth: {
        current: { principalId: "u1", attributes: { userId: "u1", slackUserId: "U1", channelId: "D1", ...attributes } },
        initiator: null,
      },
    },
  };
  const next = vi.fn(async () => {});
  const emit = (name: string, data: unknown) => handler(name)(data, channel, ctx, next);
  return { channel, alias, next, emit };
}

const toolAction = { callId: "c1", toolName: "list-reminders", input: {} };
const noReplyAction = { callId: "c2", toolName: "no-reply", input: {} };
const postsTo = (channel: string) =>
  mocks.post.mock.calls.filter(([endpoint, body]) => endpoint === "chat.postMessage" && body.channel === channel);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.claimProactivePost.mockResolvedValue(true);
});

describe("a run Manfrod starts on its own", () => {
  it("posts nothing and opens no thread when it ends with no-reply", async () => {
    const { emit, next } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("turn.started", { turnId: "t1" });
    await emit("message.appended", { turnId: "t1", messageDelta: "Sprawdzam limity" });
    await emit("actions.requested", { turnId: "t1", stepIndex: 0, actions: [toolAction] });
    await emit("action.result", { turnId: "t1", result: { callId: "c1", toolName: "list-reminders", output: "ok" } });
    await emit("message.completed", { turnId: "t1", finishReason: "tool-calls", message: "Sprawdzam limity" });
    await emit("actions.requested", { turnId: "t1", stepIndex: 1, actions: [noReplyAction] });
    await emit("message.completed", { turnId: "t1", finishReason: "tool-calls", message: "" });
    await emit("turn.completed", { turnId: "t1" });
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.openProactiveThread).not.toHaveBeenCalled();
    expect(mocks.claimProactivePost).not.toHaveBeenCalled();
    expect(getStream("D1", "")).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("posts nothing for an empty final reply", async () => {
    const { emit } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("message.completed", { turnId: "t1", finishReason: "stop", message: "  " });
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.openProactiveThread).not.toHaveBeenCalled();
  });

  it("opens one thread with the first real reply, posts into it and routes replies there", async () => {
    const { emit, channel, alias } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("message.completed", { turnId: "t1", finishReason: "stop", message: "Limit Claude resetuje się jutro o 9:00." });
    expect(mocks.claimProactivePost).toHaveBeenCalledWith({ channelId: "D1", key: "recurring:r1", kind: "trigger" });
    expect(mocks.openProactiveThread).toHaveBeenCalledOnce();
    expect(mocks.openProactiveThread.mock.calls[0][1]).toEqual({
      key: "recurring:r1",
      titleSource: "[Recurring Reminder: usage]",
      titleInOwnLanguage: false,
    });
    const posts = postsTo("D1");
    expect(posts).toHaveLength(1);
    expect(posts[0][1].thread_ts).toBe("111.1");
    expect(channel.state.threadTs).toBe("111.1");
    expect(alias).toHaveBeenCalledWith("D1:111.1");
    expect(mocks.persistAssistantMessage).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "u1" }),
      "D1:111.1",
      "Limit Claude resetuje się jutro o 9:00.",
    );
  });

  it("continues in the job's existing thread instead of opening a new one", async () => {
    const { emit, alias } = setup({ kind: "trigger", threadTs: "50.1", ...PROACTIVE }, "50.1");
    await emit("message.completed", { turnId: "t1", finishReason: "stop", message: "Limit resetuje się za godzinę." });
    expect(mocks.openProactiveThread).not.toHaveBeenCalled();
    expect(postsTo("D1").map(([, body]) => body.thread_ts)).toEqual(["50.1"]);
    expect(mocks.touchProactiveThread).toHaveBeenCalledWith("D1", "50.1");
    expect(alias).not.toHaveBeenCalled();
    expect(mocks.persistAssistantMessage).not.toHaveBeenCalled();
  });

  it("opens a new thread when the job's old thread is gone", async () => {
    mocks.post.mockResolvedValueOnce({ ok: false, error: "thread_not_found" } as never);
    const { emit } = setup({ kind: "trigger", threadTs: "50.1", ...PROACTIVE }, "50.1");
    await emit("message.completed", { turnId: "t1", finishReason: "stop", message: "Limit resetuje się za godzinę." });
    expect(mocks.openProactiveThread).toHaveBeenCalledOnce();
    expect(postsTo("D1").map(([, body]) => body.thread_ts)).toEqual(["50.1", "111.1"]);
    expect(mocks.claimProactivePost).toHaveBeenCalledOnce();
  });

  it("drops the reply and opens nothing when the recipient's budget is spent", async () => {
    mocks.claimProactivePost.mockResolvedValue(false);
    const { emit, channel } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("message.completed", { turnId: "t1", finishReason: "stop", message: "Kolejny raport" });
    expect(mocks.post).not.toHaveBeenCalled();
    expect(mocks.openProactiveThread).not.toHaveBeenCalled();
    expect(channel.state.threadTs).toBeNull();
  });

  it("posts a background routine's reply as plain text without feedback buttons", async () => {
    const { emit } = setup({ kind: "skill_user", proactive: "1", proactiveKey: "skill:firmowid-session-check" });
    await emit("message.completed", { turnId: "t1", finishReason: "stop", message: "Sesja trwa od 9:00" });
    const [, body] = postsTo("D1")[0];
    expect(body.thread_ts).toBe("111.1");
    expect(body.blocks).toBeUndefined();
  });

  it("posts no error notice when the budget check itself fails", async () => {
    mocks.claimProactivePost.mockRejectedValueOnce(new Error("db down"));
    const { emit } = setup({ kind: "trigger", ...PROACTIVE });
    await expect(emit("message.completed", { turnId: "t1", finishReason: "stop", message: "Raport" })).resolves.toBeUndefined();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it("keeps a failed run out of the DM", async () => {
    const { emit, next } = setup({ kind: "trigger", ...PROACTIVE });
    await emit("turn.failed", { turnId: "t1", code: "x", message: "boom" });
    expect(next).not.toHaveBeenCalled();
    expect(mocks.post).not.toHaveBeenCalled();
  });
});

describe("a reply to a person", () => {
  it("is never counted against the budget", async () => {
    mocks.claimProactivePost.mockResolvedValue(false);
    const { emit } = setup({ kind: "slack", threadTs: "111.1", messageTs: "112.1" }, "111.1");
    await emit("message.completed", { turnId: "t2", finishReason: "stop", message: "Jasne, sprawdzę." });
    expect(mocks.claimProactivePost).not.toHaveBeenCalled();
    expect(mocks.openProactiveThread).not.toHaveBeenCalled();
    expect(postsTo("D1").map(([, body]) => body.thread_ts)).toEqual(["111.1"]);
  });

  it("still shows progress and the error notice", async () => {
    const { emit, next } = setup({ kind: "slack", threadTs: "111.1", messageTs: "112.1" }, "111.1");
    await emit("turn.failed", { turnId: "t2", code: "x", message: "boom" });
    expect(next).toHaveBeenCalledOnce();
  });
});
