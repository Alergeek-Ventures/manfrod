import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
if (enabled) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

type Body = Record<string, unknown>;

const mocks = vi.hoisted(() => {
  let ts = 5000;
  return {
    post: vi.fn(async (_endpoint: string, _body: Record<string, unknown>) => ({ ok: true as const, body: { ts: `${(ts += 1)}.0001` } })),
  };
});

vi.mock("../../lib/slack/api.ts", async (original) => ({
  ...(await original<object>()),
  post: mocks.post,
  setTitle: vi.fn(async () => ({ ok: true, body: {} })),
  deleteMessage: vi.fn(async () => ({ ok: true, body: {} })),
  listFullThread: vi.fn(async () => []),
  channelHistory: vi.fn(async () => []),
}));
vi.mock("../../lib/agent/titles.ts", () => ({
  threadTitle: async (text: string) => `Title: ${text.slice(0, 16)}`,
  planTitle: async () => "Plan",
}));
vi.mock("../../lib/inngest/client.ts", async (original) => ({ ...(await original<object>()), sendEvent: vi.fn(async () => true) }));
vi.mock("../../lib/self-modify-pulls.ts", async (original) => ({ ...(await original<object>()), openProposals: vi.fn(async () => []) }));

const { db, tables } = await import("../../lib/db/index.ts");
const { eq, inArray } = await import("drizzle-orm");
const { ADMIN_ROLE, findOrCreateBySlackId } = await import("../../lib/accounts.ts");
const { withAgentRuntime } = await import("../../lib/inngest/runtime.ts");
const { manfrodRenderer } = await import("../../lib/slack/renderer.ts");
const { runTaskCheck } = await import("../../lib/tasks/run.ts");

type Tool = { execute: (input: unknown, ctx: unknown) => Promise<string> };
const createTask = (await import("../../agent/tools/create-task.ts")).default as unknown as Tool;
const followup = (await import("../../agent/tools/schedule-followup-check.ts")).default as unknown as Tool;
const requestCapability = (await import("../../agent/tools/request-capability.ts")).default as unknown as Tool;

const slackIds: string[] = [];
const channels: string[] = [];

async function person(role = "") {
  const slackId = `UB${randomUUID().slice(0, 9).toUpperCase()}`;
  const channel = `DB${randomUUID().slice(0, 9).toUpperCase()}`;
  slackIds.push(slackId);
  channels.push(channel);
  const user = await findOrCreateBySlackId(slackId, channel, "Franek", null);
  if (role) await db.update(tables.users).set({ role }).where(eq(tables.users.id, user.id));
  return { ...user, role, channel };
}

type Handler = (data: unknown, channel: unknown, ctx: unknown, next: () => Promise<void>) => Promise<void>;

function run(attributes: Record<string, unknown>) {
  const sessionId = randomUUID();
  const ctx = {
    toolName: "create-task",
    session: {
      id: sessionId,
      turn: { id: "turn-1", sequence: 1 },
      auth: { current: { principalId: attributes.userId, attributes }, initiator: null },
    },
  };
  const alias = vi.fn();
  const channel = {
    state: { channelId: attributes.channelId, threadTs: attributes.threadTs ?? null } as Body,
    continuation: { token: "x", alias },
  };
  const emit = (name: string, data: Body = {}) =>
    (manfrodRenderer.events as Record<string, Handler>)[name]({ turnId: "turn-1", ...data }, channel, ctx, async () => {});
  return { ctx, channel, alias, emit, runId: `${sessionId}:turn-1` };
}

const recurringRun = (user: { id: string; slackId: string; channel: string }) =>
  run({
    userId: user.id,
    slackUserId: user.slackId,
    kind: "trigger",
    channelId: user.channel,
    proactive: "1",
    proactiveKey: `recurring:${randomUUID()}`,
    proactiveTitleSource: "[Recurring Reminder: usage]\n\nCheck AI limits",
    readableLevels: ["internal"],
    writeAccess: ["internal"],
  });

const taskInput = { title: "Limity AI", goal: "g", success_criteria: "s", check_every_minutes: 60 };
const final = (message: string) => ({ finishReason: "stop", message });
const tasksOf = (userId: string) => db.select().from(tables.agentTasks).where(eq(tables.agentTasks.ownerUserId, userId));
const posts = () => mocks.post.mock.calls.filter(([endpoint]) => endpoint === "chat.postMessage").map(([, body]) => body);

async function captureRuns<T>(work: () => Promise<T>) {
  const sent: { target: { channelId?: string; threadTs?: string; address?: string }; attributes: Record<string, unknown> }[] = [];
  const runtime = {
    sendToSlack: async (
      target: { channelId: string; threadTs?: string },
      _message: string,
      auth: { attributes: Record<string, unknown> },
    ) => {
      sent.push({ target, attributes: auth.attributes });
    },
    startHeadless: async (address: string, _message: string, auth: { attributes: Record<string, unknown> }) => {
      sent.push({ target: { address }, attributes: auth.attributes });
      return "";
    },
    sessionEvents: async () => [],
    endSession: async () => {},
    waitUntil: () => {},
  };
  await withAgentRuntime(runtime, work);
  return sent;
}

describe.skipIf(!enabled)("records a run Manfrod started attaches to its conversation", () => {
  beforeEach(() => vi.clearAllMocks());

  afterAll(async () => {
    const owners = await db.select({ id: tables.users.id }).from(tables.users).where(inArray(tables.users.slackId, slackIds));
    const ownerIds = owners.map((owner) => owner.id);
    if (ownerIds.length > 0) {
      await db.delete(tables.capabilityRequests).where(inArray(tables.capabilityRequests.requestedByUserId, ownerIds));
      await db.delete(tables.agentTasks).where(inArray(tables.agentTasks.ownerUserId, ownerIds));
    }
    await db.delete(tables.proactiveThreads).where(inArray(tables.proactiveThreads.channelId, channels));
    await db.delete(tables.proactivePosts).where(inArray(tables.proactivePosts.channelId, channels));
    await db.delete(tables.users).where(inArray(tables.users.slackId, slackIds));
  });

  it("posts nothing when the run ends in no-reply, and the task's own check later opens the thread with content", async () => {
    const user = await person();
    const first = recurringRun(user);
    const result = await createTask.execute(taskInput, first.ctx);
    expect(result).toContain("attached to this conversation");
    await first.emit("message.completed", { finishReason: "tool-calls", message: "" });
    await first.emit("turn.completed");
    expect(mocks.post).not.toHaveBeenCalled();
    expect(await db.select().from(tables.proactiveThreads).where(eq(tables.proactiveThreads.channelId, user.channel))).toHaveLength(0);
    const [task] = await tasksOf(user.id);
    expect(task).toMatchObject({ channelId: user.channel, threadTs: null });

    const [check] = await captureRuns(() => runTaskCheck(task.id));
    expect(check.target).toEqual({ channelId: user.channel });
    expect(check.attributes).toMatchObject({
      kind: "task",
      taskId: task.id,
      proactive: "1",
      proactiveKey: `task:${task.id}`,
      proactiveUncapped: "1",
    });

    const silent = run(check.attributes);
    await silent.emit("message.completed", { finishReason: "tool-calls", message: "" });
    await silent.emit("turn.completed");
    expect(mocks.post).not.toHaveBeenCalled();

    const [again] = await captureRuns(() => runTaskCheck(task.id));
    const speaking = run(again.attributes);
    await speaking.emit("message.completed", final("Marek odpowiedział, limit resetuje się jutro."));
    const [title, reply] = posts();
    expect(title.thread_ts).toBeUndefined();
    expect(reply.thread_ts).toBe(speaking.channel.state.threadTs);
    expect(reply.text).toContain("Marek odpowiedział");
    const [bound] = await tasksOf(user.id);
    expect(bound.threadTs).toBe(speaking.channel.state.threadTs);

    const [next] = await captureRuns(() => runTaskCheck(task.id));
    expect(next.target).toEqual({ address: `task-check:${task.id}:3` });
    expect(next.attributes).toMatchObject({ kind: "task", taskId: task.id, channelId: user.channel, threadTs: bound.threadTs });
  });

  it("binds the run's task and follow-up to the thread its reply opens", async () => {
    const user = await person();
    const reply = recurringRun(user);
    await createTask.execute(taskInput, reply.ctx);
    const scheduled = await followup.execute(
      { instructions: "check again", at: new Date(Date.now() + 3_600_000).toISOString() },
      reply.ctx,
    );
    expect(scheduled).toContain("attached to this conversation");
    const jobId = Number(/job #(\d+)/.exec(scheduled)![1]);
    expect(mocks.post).not.toHaveBeenCalled();

    await reply.emit("message.completed", final("Limit Claude resetuje się jutro."));
    const [title, message] = posts();
    expect(title.thread_ts).toBeUndefined();
    const threadTs = message.thread_ts as string;
    expect((await tasksOf(user.id))[0].threadTs).toBe(threadTs);
    const [job] = await db.select().from(tables.jobs).where(eq(tables.jobs.id, jobId));
    expect(job.args).toMatchObject({ dm_channel_id: user.channel, dm_thread_ts: threadTs });
    expect(
      await db.select().from(tables.proactivePendingBindings).where(eq(tables.proactivePendingBindings.runId, reply.runId)),
    ).toHaveLength(0);
    await db.delete(tables.jobs).where(eq(tables.jobs.id, jobId));
  });

  it("opens the thread for a capability request with the card as its first message", async () => {
    const admin = await person(ADMIN_ROLE);
    const capability = recurringRun(admin);
    await createTask.execute(taskInput, capability.ctx);
    const result = await requestCapability.execute(
      {
        title: "Usage API",
        description: "Read AI subscription usage",
        reason: "r",
        message: "Potrzebuję dostępu do API zużycia.",
        approve_label: "Tak",
        reject_label: "Nie",
        checked_open_pulls: true,
      },
      capability.ctx,
    );
    expect(result).toContain("Posted the request here");
    const [card] = posts();
    expect(card.channel).toBe(admin.channel);
    expect(card.thread_ts).toBeUndefined();
    expect(JSON.stringify(card.blocks)).toContain("capability_approve");
    const cardTs = mocks.post.mock.results[0].type === "return" ? ((await mocks.post.mock.results[0].value).body.ts as string) : null;
    expect((await tasksOf(admin.id))[0].threadTs).toBe(cardTs);

    await capability.emit("action.result", { result: { callId: "c1", toolName: "request-capability", output: result } });
    expect(capability.channel.state.threadTs).toBe(cardTs);
    expect(capability.alias).toHaveBeenCalledWith(`${admin.channel}:${cardTs}`);
    await capability.emit("message.completed", final("Poprosiłem o dostęp."));
    expect(posts().map((body) => body.thread_ts)).toEqual([undefined, cardTs]);
  });
});
