import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentRuntime, HandoffAuth, SlackTarget } from "../../lib/inngest/runtime.ts";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
vi.hoisted(() => {
  if (process.env.TEST_DATABASE_URL) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
  process.env.AV_CLOUD_MCP_URL = "https://avcloud.test/mcp";
});

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
  tools: vi.fn(),
  members: vi.fn(async () => [] as string[]),
  audience: vi.fn(async () => "internal"),
  kicked: vi.fn(async () => false),
}));
vi.mock("../../lib/inngest/client.ts", async (original) => ({ ...(await original<object>()), sendEvent: async () => true }));
vi.mock("../../lib/mcp/tools.ts", async (original) => ({
  ...(await original<object>()),
  callUserMcp: mocks.call,
  listUserMcpTools: mocks.tools,
}));
vi.mock("../../lib/slack/thread-permission.ts", async (original) => ({ ...(await original<object>()), isKicked: mocks.kicked }));
vi.mock("../../lib/slack/api.ts", async (original) => ({ ...(await original<object>()), channelMembers: mocks.members }));
vi.mock("../../lib/memory/access.ts", async (original) => ({ ...(await original<object>()), channelAudience: mocks.audience }));

const { db, tables } = await import("../../lib/db/index.ts");
const { executeJob } = await import("../../lib/jobs/execute.ts");
const { reviveWatches } = await import("../../lib/av-sessions/index.ts");
const { withAgentRuntime } = await import("../../lib/inngest/runtime.ts");
const integrations = (await import("../../agent/tools/integrations.ts")).default as any;
const follow = (await import("../../agent/tools/follow-av-session.ts")).default as any;

const run = randomUUID().slice(0, 8);
const ids = { user: randomUUID(), other: randomUUID(), slack: `U${run}`, channel: `C${run}` };
const START = "avcloud__coordinator_session_start";
const CONTINUE = "avcloud__coordinator_session_continue";

let sessionId: string;
let threadTs: string;
let session: { status: string; idle?: number; answer: string };
let sent: { target: SlackTarget; message: string; auth: HandoffAuth }[];

const runtime = { sendToSlack: async (target, message, auth) => void sent.push({ target, message, auth }) } as AgentRuntime;

const context = (over: Record<string, string> = {}, userId = ids.user) => ({
  toolName: "follow-av-session",
  session: {
    id: "s",
    turn: { id: "t" },
    auth: {
      current: { principalId: userId, attributes: { userId, kind: "slack", channelId: ids.channel, threadTs, ...over } },
      initiator: null,
    },
  },
});
const call = async (name: string, input: object, over: Record<string, string> = {}): Promise<string> =>
  (await integrations.events["turn.started"]({}, context(over)))[name].execute(input, context(over));
const watches = () => db.select().from(tables.avSessionWatches).where(eq(tables.avSessionWatches.sessionId, sessionId));
const active = async () => (await watches()).filter((watch) => watch.status === "active");
const check = async () => {
  const [watch] = await active();
  await withAgentRuntime(runtime, () =>
    executeJob({ kind: "av_session_check", args: { watch_id: watch.id, check: watch.checks } } as never),
  );
};
const answers = (answer: string) => (session = { status: "idle", idle: Date.now() + 1, answer });

describe.runIf(enabled)("AV Cloud sessions", () => {
  beforeEach(async () => {
    sessionId = `ses_${randomUUID().slice(0, 8)}`;
    threadTs = `${Date.now()}.${Math.floor(Math.random() * 1e6)}`;
    session = { status: "running", answer: "" };
    sent = [];
    mocks.members.mockResolvedValue([ids.slack]);
    mocks.audience.mockResolvedValue("internal");
    mocks.kicked.mockResolvedValue(false);
    mocks.tools.mockResolvedValue(
      [START, CONTINUE].map((name) => ({
        name,
        description: name,
        inputSchema: { type: "object", properties: {} },
        providerId: "avcloud",
        remoteName: name.replace("avcloud__", ""),
        host: "avcloud.test",
      })),
    );
    mocks.call.mockReset().mockImplementation(async (_user: string, _provider: string, name: string) => {
      const time = { updated: Date.now(), ...(session.idle ? { idle: session.idle } : {}) };
      if (name === "coordinator_session_status")
        return { ok: true, text: JSON.stringify({ status: session.status, session_id: sessionId, session: { title: "Access", time } }) };
      if (name === "coordinator_session_results")
        return { ok: true, text: JSON.stringify({ messages: [{ type: "assistant", content: [{ type: "text", text: session.answer }] }] }) };
      return { ok: true, text: JSON.stringify({ session_id: sessionId, status: "starting" }) };
    });
    const now = new Date();
    for (const [id, slackId] of [
      [ids.user, ids.slack],
      [ids.other, `V${run}`],
    ])
      await db
        .insert(tables.users)
        .values({
          slackId,
          slackDmChannelId: `D${slackId}`,
          email: `${slackId}@example.com`,
          insertedAt: now,
          updatedAt: now,
          ...{ id },
        } as never)
        .onConflictDoNothing();
  });

  afterAll(async () => {
    await db.delete(tables.avSessionWatches).where(eq(tables.avSessionWatches.userId, ids.user));
    for (const id of [ids.user, ids.other]) await db.delete(tables.users).where(eq(tables.users.id, id));
  });

  it("bring the answer back to the thread on their own and stop after a one-off", async () => {
    const result = await call(START, { project: "infrastructure", prompt: "Check access", watch: "once", watch_goal: "Who has access" });
    expect(result).toContain(`Following ${sessionId} (once)`);
    expect(mocks.call).toHaveBeenCalledWith(ids.user, "avcloud", "coordinator_session_start", {
      project: "infrastructure",
      prompt: "Check access",
    });
    await check();
    expect(sent).toEqual([]);
    answers("Both are admins.");
    await check();
    expect(sent).toHaveLength(1);
    expect(sent[0].target).toEqual({ channelId: ids.channel, threadTs });
    expect(sent[0].message).toContain("Both are admins.");
    expect(sent[0].auth.attributes).toMatchObject({ userId: ids.user, kind: "av_session", threadTs });
    expect(await active()).toEqual([]);
  });

  it("keep longer work followed after each answer, without repeating one", async () => {
    await call(START, { prompt: "Finish the PR", watch: "until_done", watch_goal: "PR ready" });
    answers("Tests are running.");
    await check();
    await check();
    expect(sent).toHaveLength(1);
    answers("PR is ready.");
    session.idle! += 1000;
    await check();
    expect(sent).toHaveLength(2);
    expect(await active()).toHaveLength(1);
  });

  it("ignore the answer given before a new prompt", async () => {
    answers("Old answer");
    await call(CONTINUE, { session_id: sessionId, prompt: "And live?", watch: "once", watch_goal: "Live state" });
    await check();
    expect(sent).toEqual([]);
    session.idle! += 1000;
    await check();
    expect(sent).toHaveLength(1);
  });

  it("started by a run without a thread come back to the thread that run opened", async () => {
    const [channelId, opened] = [`D${ids.slack}`, threadTs];
    await call(START, { prompt: "x", watch: "once", watch_goal: "g" }, { channelId, threadTs: "", kind: "trigger", proactive: "1" });
    expect((await active())[0]).toMatchObject({ channelId, threadTs: null, runId: "s:t" });
    await db.insert(tables.proactiveThreads).values({ channelId, threadTs: opened, runId: "s:t" });
    answers("Done");
    await check();
    expect(sent[0].target).toEqual({ channelId, threadTs: opened });
    await db.delete(tables.proactiveThreads).where(eq(tables.proactiveThreads.threadTs, opened));
  });

  it("cannot be followed past the first request's limit by a run they woke", async () => {
    const limit = new Date(Date.now() + 60_000);
    await call(
      CONTINUE,
      { session_id: sessionId, prompt: "Go on", watch: "until_done", watch_goal: "g" },
      { avSessionLimit: limit.toISOString() },
    );
    expect((await active())[0].expiresAt).toEqual(limit);
  });

  it("are not followed when starting failed or nobody needs the result", async () => {
    await call(START, { prompt: "x", watch: "none", watch_goal: "" });
    mocks.call.mockResolvedValue({ ok: false, reason: "tool", text: `No such project, ${sessionId}` });
    expect(await call(START, { prompt: "x", watch: "once", watch_goal: "g" })).toContain("No such project");
    expect(await watches()).toEqual([]);
  });

  it("go quiet when the person left the channel, it became a client's or Manfrod was sent away", async () => {
    const start = () => call(START, { prompt: "x", watch: "once", watch_goal: "g" });
    await start();
    answers("Secret");
    mocks.members.mockResolvedValue([]);
    await check();
    mocks.members.mockResolvedValue([ids.slack]);
    await start();
    mocks.audience.mockResolvedValue("external");
    await check();
    mocks.audience.mockResolvedValue("internal");
    await start();
    mocks.kicked.mockResolvedValue(true);
    await check();
    expect(sent).toEqual([]);
    expect(await active()).toEqual([]);
  });

  it("are picked up again when a check was lost, and an old check does nothing", async () => {
    await call(START, { prompt: "x", watch: "once", watch_goal: "g" });
    const [watch] = await active();
    await db
      .update(tables.avSessionWatches)
      .set({ nextCheckAt: new Date(Date.now() - 3_600_000) })
      .where(eq(tables.avSessionWatches.id, watch.id));
    await reviveWatches();
    expect((await active())[0].checks).toBe(watch.checks + 1);
    answers("Done");
    await withAgentRuntime(runtime, () =>
      executeJob({ kind: "av_session_check", args: { watch_id: watch.id, check: watch.checks } } as never),
    );
    expect(sent).toEqual([]);
  });

  describe("follow-av-session", () => {
    const input = { action: "follow", mode: "until_done", goal: "Done" };
    const use = (args: object, over = {}, userId = ids.user) => follow.execute(args, context(over, userId));

    it("follows a session the person can read and stops from its thread only", async () => {
      expect(await use({ ...input, session_id: sessionId })).toContain(`Following ${sessionId}`);
      expect(await use({ action: "stop", session_id: sessionId }, { threadTs: "1.1" }, ids.other)).toContain(
        "No session was being followed",
      );
      expect(await active()).toHaveLength(1);
      expect(await use({ action: "stop" }, {}, ids.other)).toContain(`No longer following ${sessionId}`);
      expect(await active()).toEqual([]);
    });

    it("refuses a session the person can't read, a client channel and a missing goal", async () => {
      expect(await use({ action: "follow", session_id: sessionId })).toContain("Give session_id and goal");
      mocks.audience.mockResolvedValue("external");
      expect(await use({ ...input, session_id: sessionId })).toContain("turned off in this kind of channel");
      mocks.audience.mockResolvedValue("internal");
      mocks.call.mockResolvedValue({ ok: false, reason: "tool", text: "not found" });
      expect(await use({ ...input, session_id: sessionId })).toContain("can't be read");
      expect(await watches()).toEqual([]);
    });
  });
});
