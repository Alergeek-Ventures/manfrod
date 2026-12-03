import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
if (enabled) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

const mocks = vi.hoisted(() => {
  let ts = 1000;
  return {
    post: vi.fn(async (_endpoint: string, _body: Record<string, unknown>) => ({ ok: true as const, body: { ts: `${(ts += 1)}.0001` } })),
    warn: vi.fn(),
    deleteMessage: vi.fn(async (_channel: string, _ts: string) => ({ ok: true as const, body: {} })),
  };
});

vi.mock("../../lib/slack/api.ts", () => ({ post: mocks.post, deleteMessage: mocks.deleteMessage }));
vi.mock("../../lib/agent/titles.ts", () => ({ threadTitle: async (text: string) => `Title: ${text.slice(0, 20)}` }));
vi.mock("../../lib/log.ts", () => ({
  logger: () => ({ debug: vi.fn(), info: vi.fn(), warn: mocks.warn, error: vi.fn() }),
}));

const { db, tables } = await import("../../lib/db/index.ts");
const { and, eq, inArray, sql } = await import("drizzle-orm");
const { findOrCreateBySlackId } = await import("../../lib/accounts.ts");
const { withAgentRuntime } = await import("../../lib/inngest/runtime.ts");
const proactive = await import("../../lib/proactive.ts");
const limits = await import("../../lib/proactive-limits.ts");

const channels: string[] = [];
const slackIds: string[] = [];
const newChannel = () => {
  const id = `DT${randomUUID().slice(0, 9).toUpperCase()}`;
  channels.push(id);
  return id;
};

async function person() {
  const slackId = `UT${randomUUID().slice(0, 9).toUpperCase()}`;
  slackIds.push(slackId);
  return findOrCreateBySlackId(slackId, newChannel(), "Franek", null);
}

type Sent = { target: { channelId: string; threadTs?: string }; message: string; attributes: Record<string, unknown> };

async function run<T>(work: () => Promise<T>): Promise<{ result: T; sent: Sent[] }> {
  const sent: Sent[] = [];
  const runtime = {
    sendToSlack: async (target: Sent["target"], message: string, auth: { attributes: Record<string, unknown> }) => {
      sent.push({ target, message, attributes: auth.attributes });
    },
    startHeadless: async () => "",
    sessionEvents: async () => [],
    endSession: async () => {},
    waitUntil: () => {},
  };
  const result = await withAgentRuntime(runtime, work);
  return { result, sent };
}

const threadsIn = (channel: string) => db.select().from(tables.proactiveThreads).where(eq(tables.proactiveThreads.channelId, channel));
const run1 = {
  key: "recurring:r1",
  titleSource: "[Recurring Reminder: usage]\n\nCheck AI limits",
  titleInOwnLanguage: false,
  capped: true,
};
let runs = 0;
const newRunId = () => `session-${randomUUID()}:turn-${(runs += 1)}`;
const claim = (channelId: string, key: string | null, kind = "trigger", runId = newRunId()) =>
  limits.claimProactivePost({ channelId, key, kind, runId });

describe.skipIf(!enabled)("proactive threads", () => {
  beforeEach(() => vi.clearAllMocks());

  afterAll(async () => {
    await db.delete(tables.proactiveThreads).where(inArray(tables.proactiveThreads.channelId, channels));
    await db.delete(tables.proactivePosts).where(inArray(tables.proactivePosts.channelId, channels));
    await db.delete(tables.users).where(inArray(tables.users.slackId, slackIds));
  });

  it("starts a run without posting anything or creating a thread", async () => {
    const user = await person();
    const { result, sent } = await run(() =>
      proactive.deliverProactive(user.id, "[Recurring Reminder: usage]\n\nCheck limits", { kind: "trigger", key: "recurring:r1" }),
    );
    expect(result).toEqual({ ok: true });
    expect(mocks.post).not.toHaveBeenCalled();
    expect(await threadsIn(user.slackDmChannelId!)).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(sent[0].target).toEqual({ channelId: user.slackDmChannelId });
    expect(sent[0].attributes).toMatchObject({
      kind: "trigger",
      proactive: "1",
      proactiveKey: "recurring:r1",
      channelId: user.slackDmChannelId,
    });
    expect(sent[0].attributes.threadTs).toBeUndefined();
    expect(sent[0].attributes.proactiveTitleSource).toContain("Recurring Reminder: usage");
  });

  it("opens one keyed thread when a run replies and continues the next run in it", async () => {
    const user = await person();
    const channel = user.slackDmChannelId!;
    const opened = await proactive.openProactiveThread(channel, run1, "Limit resets tomorrow");
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(mocks.post).toHaveBeenCalledOnce();
    expect(mocks.post.mock.calls[0][1]).toEqual({ channel, text: "Title: Check AI limits" });
    const rows = await threadsIn(channel);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ threadTs: opened.threadTs, threadKey: "recurring:r1", titled: true });
    expect(rows[0].lastPostedAt).not.toBeNull();

    const { sent } = await run(() => proactive.deliverProactive(user.id, "again", { kind: "trigger", key: "recurring:r1" }));
    expect(sent[0].target).toEqual({ channelId: channel, threadTs: opened.threadTs });
    expect(sent[0].attributes.threadTs).toBe(opened.threadTs);

    const other = await run(() => proactive.deliverProactive(user.id, "other job", { kind: "trigger", key: "recurring:r2" }));
    expect(other.sent[0].target).toEqual({ channelId: channel });
    const unkeyed = await run(() => proactive.deliverProactive(user.id, "nudge", { kind: "nudge_daily" }));
    expect(unkeyed.sent[0].target).toEqual({ channelId: channel });
  });

  it("starts a fresh thread once the job's thread is a week old, even if it is still busy", async () => {
    const user = await person();
    const channel = user.slackDmChannelId!;
    const opened = await proactive.openProactiveThread(channel, run1, "x");
    if (!opened.ok) throw new Error(opened.error);
    expect(await proactive.keyedThread(channel, "recurring:r1")).toBe(opened.threadTs);
    await db
      .update(tables.proactiveThreads)
      .set({ insertedAt: sql`timezone('UTC'::text, now()) - interval '8 days'` })
      .where(and(eq(tables.proactiveThreads.channelId, channel), eq(tables.proactiveThreads.threadTs, opened.threadTs)));
    await proactive.touchProactiveThread(channel, opened.threadTs);
    expect(await proactive.keyedThread(channel, "recurring:r1")).toBeNull();
  });

  it("never reuses another person's thread for the same job", async () => {
    const first = await person();
    const second = await person();
    const opened = await proactive.openProactiveThread(first.slackDmChannelId!, run1, "x");
    if (!opened.ok) throw new Error(opened.error);
    const { sent } = await run(() => proactive.deliverProactive(second.id, "run", { kind: "trigger", key: "recurring:r1" }));
    expect(sent[0].target).toEqual({ channelId: second.slackDmChannelId });
  });

  it("runs follow-ups uncapped, in their thread or a new one when it is not the person's DM", async () => {
    const user = await person();
    const channel = user.slackDmChannelId!;
    const inThread = await run(() =>
      proactive.continueProactive(user.id, "follow up", { channelId: channel, threadTs: "5.1" }, { kind: "trigger", key: "trigger:t1" }),
    );
    expect(inThread.sent[0].target).toEqual({ channelId: channel, threadTs: "5.1" });
    expect(inThread.sent[0].attributes.proactiveUncapped).toBe("1");
    const elsewhere = await run(() =>
      proactive.continueProactive(user.id, "follow up", { channelId: "COTHER", threadTs: "1.1" }, { kind: "trigger", key: "trigger:t1" }),
    );
    expect(elsewhere.sent[0].target).toEqual({ channelId: channel });
    expect(elsewhere.sent[0].attributes.proactiveUncapped).toBe("1");
  });

  it("opens a run's thread once for all its tools, with the job key and one budget claim", async () => {
    const user = await person();
    const channel = user.slackDmChannelId!;
    const runId = newRunId();
    const results = await Promise.all(
      [0, 1, 2].map(() => proactive.ensureRunThread({ channel, runId, run: run1, kind: "trigger", fallbackTitle: "x" })),
    );
    const threadTs = results[0].ok ? results[0].threadTs : null;
    expect(results.every((result) => result.ok && result.threadTs === threadTs)).toBe(true);
    expect(mocks.post).toHaveBeenCalledOnce();
    expect(await proactive.runThread(runId)).toBe(threadTs);
    expect((await threadsIn(channel))[0]).toMatchObject({ threadKey: "recurring:r1", runId });
    const posts = await db.select().from(tables.proactivePosts).where(eq(tables.proactivePosts.runId, runId));
    expect(posts).toHaveLength(1);
    expect(await claim(channel, "recurring:r1", "trigger", runId)).toEqual({ id: posts[0].id, fresh: false });
  });

  it("refuses to open a run's thread over budget and releases the claim when Slack fails", async () => {
    const user = await person();
    const channel = user.slackDmChannelId!;
    await claim(channel, "recurring:r1");
    const refused = await proactive.ensureRunThread({ channel, runId: newRunId(), run: run1, kind: "trigger", fallbackTitle: "x" });
    expect(refused).toEqual({ ok: false, error: expect.stringContaining("too many messages") });
    expect(mocks.post).not.toHaveBeenCalled();

    mocks.post.mockResolvedValueOnce({ ok: false, error: "channel_not_found" } as never);
    const runId = newRunId();
    const failed = await proactive.ensureRunThread({
      channel,
      runId,
      run: { ...run1, key: "recurring:r9" },
      kind: "trigger",
      fallbackTitle: "x",
    });
    expect(failed.ok).toBe(false);
    expect(await db.select().from(tables.proactivePosts).where(eq(tables.proactivePosts.runId, runId))).toHaveLength(0);
  });

  it("opens an uncapped run's thread without touching the budget", async () => {
    const user = await person();
    const runId = newRunId();
    const opened = await proactive.ensureRunThread({
      channel: user.slackDmChannelId!,
      runId,
      run: { ...run1, key: "trigger:t1", capped: false },
      kind: "trigger",
      fallbackTitle: "x",
    });
    expect(opened.ok).toBe(true);
    expect(await db.select().from(tables.proactivePosts).where(eq(tables.proactivePosts.runId, runId))).toHaveLength(0);
  });

  it("deletes an empty thread together with its row", async () => {
    const user = await person();
    const channel = user.slackDmChannelId!;
    const opened = await proactive.openProactiveThread(channel, run1, "x");
    if (!opened.ok) throw new Error(opened.error);
    await proactive.discardProactiveThread(channel, opened.threadTs);
    expect(mocks.deleteMessage).toHaveBeenCalledWith(channel, opened.threadTs);
    expect(await threadsIn(channel)).toHaveLength(0);
  });
});

describe.skipIf(!enabled)("proactive budget", () => {
  beforeEach(() => vi.clearAllMocks());

  it("allows one message per job within the gap and logs the dropped one", async () => {
    const channelId = newChannel();
    expect(await claim(channelId, "recurring:r1")).toMatchObject({ fresh: true });
    expect(await claim(channelId, "recurring:r1")).toBeNull();
    expect(mocks.warn).toHaveBeenCalledOnce();
    expect(mocks.warn.mock.calls[0][0]).toContain("dropped a trigger message");
    expect(mocks.warn.mock.calls[0][0]).toContain("recurring:r1");
    expect(await claim(channelId, "recurring:r2")).not.toBeNull();
    expect(await claim(newChannel(), "recurring:r1")).not.toBeNull();
  });

  it("frees a released claim for the next run", async () => {
    const channelId = newChannel();
    const first = await claim(channelId, "recurring:r1");
    await limits.releaseProactivePost(first);
    expect(await claim(channelId, "recurring:r1")).not.toBeNull();
    await limits.releaseProactivePost({ id: -1, fresh: false });
  });

  it("allows the job again once the gap has passed", async () => {
    const channelId = newChannel();
    await db.insert(tables.proactivePosts).values({
      channelId,
      threadKey: "recurring:r1",
      kind: "trigger",
      postedAt: sql`timezone('UTC'::text, now()) - make_interval(mins => ${limits.JOB_POST_GAP_MINUTES + 1})`,
    });
    expect(await claim(channelId, "recurring:r1")).not.toBeNull();
  });

  it("caps messages per recipient per day, even when claimed concurrently", async () => {
    const channelId = newChannel();
    const results = await Promise.all(
      Array.from({ length: limits.DAILY_POSTS_PER_RECIPIENT + 4 }, (_, index) =>
        claim(channelId, index % 2 ? null : `job:${index}`, "nudge"),
      ),
    );
    expect(results.filter(Boolean)).toHaveLength(limits.DAILY_POSTS_PER_RECIPIENT);
    expect(mocks.warn).toHaveBeenCalledTimes(4);
    expect(mocks.warn.mock.calls[0][0]).toContain(`${limits.DAILY_POSTS_PER_RECIPIENT} messages started on its own`);
  });

  it("forgets posts older than two days", async () => {
    const channelId = newChannel();
    await db.insert(tables.proactivePosts).values([
      { channelId, kind: "trigger", postedAt: sql`timezone('UTC'::text, now()) - interval '3 days'` },
      { channelId, kind: "trigger" },
    ]);
    await limits.pruneProactivePosts();
    expect(await db.select().from(tables.proactivePosts).where(eq(tables.proactivePosts.channelId, channelId))).toHaveLength(1);
  });
});
