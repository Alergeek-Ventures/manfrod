import { describe, expect, it } from "vitest";
import { startsWork, withoutWatchFields, withWatchFields } from "../../agent/lib/av-sessions.ts";
import { wakePrompt } from "../../lib/av-sessions/check.ts";
import { latestAnswer, parseStatus, sessionIdIn, type ReadResult } from "../../lib/av-sessions/client.ts";
import { checkDelay, judge, MAX_ERRORS, QUIET_AFTER_MS, STALLED_AFTER_MS, type WakeReason } from "../../lib/av-sessions/pace.ts";

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-22T16:00:00Z");

const watch = (over: Partial<Parameters<typeof judge>[0]> = {}): Parameters<typeof judge>[0] => ({
  mode: "once",
  seenIdleAt: NOW - 60 * MINUTE,
  sessionStatus: "running",
  stallReported: false,
  errors: 0,
  movedAt: new Date(NOW - 10 * MINUTE),
  activeAt: new Date(NOW - MINUTE),
  expiresAt: new Date(NOW + 60 * MINUTE),
  ...over,
});
const read = (status: string, over: object = {}): ReadResult => ({
  ok: true,
  value: { status, idleAt: NOW - 60 * MINUTE, activeAt: NOW, title: "T", outcome: null, error: null, ...over },
});
const verdict = (...args: Parameters<typeof judge>) => {
  const { wake, close } = judge(...args);
  return { wake, close };
};

describe("AV Cloud responses", () => {
  const status = {
    last_outcome: "succeeded",
    session: {
      id: "ses_d61e",
      title: "Deploy",
      time: { busy: 1797951692732, created: 1, idle: 1797951734700, updated: 1797951734692, viewed: 9e15 },
    },
    session_id: "ses_d61e",
    status: "idle",
  };

  it("are read into a status, ignoring when someone only viewed the session", () => {
    expect(parseStatus(JSON.stringify(status))).toEqual({
      status: "idle",
      idleAt: 1797951734700,
      activeAt: 1797951734700,
      title: "Deploy",
      outcome: "succeeded",
      error: null,
    });
    expect(parseStatus(JSON.stringify({ status: "starting", session_id: "ses_1" }))).toMatchObject({ status: "starting", idleAt: 0 });
    expect(parseStatus("not json")).toBeNull();
  });

  it("give the newest assistant text, past idle markers and tool-only messages", () => {
    const messages = [
      { type: "idle", outcome: "succeeded" },
      { type: "assistant", content: [{ type: "tool" }] },
      { type: "assistant", content: [{ type: "text", text: "Done." }] },
      { type: "assistant", content: [{ type: "text", text: "Older" }] },
    ];
    expect(latestAnswer(JSON.stringify({ messages }))).toBe("Done.");
    expect(latestAnswer(JSON.stringify({ messages: [] }))).toBeNull();
  });

  it("give the new session's ID", () => {
    expect(sessionIdIn('{"session_id":"ses_a1","status":"starting"}')).toBe("ses_a1");
    expect(sessionIdIn("Started ses_b2.")).toBe("ses_b2");
    expect(sessionIdIn("Unknown project")).toBeNull();
  });
});

describe("following a session", () => {
  it("checks often at first and ever less often later", () => {
    expect([0, 5, 30, 120, 600].map((minutes) => checkDelay(minutes * MINUTE) / 1000)).toEqual([30, 120, 300, 900, 1800]);
  });

  it("ends a one-off with its first new answer and keeps longer work going", () => {
    const answer = read("idle", { idleAt: NOW - 1000 });
    expect(verdict(watch(), answer, NOW)).toEqual({ wake: "answered", close: true });
    expect(verdict(watch({ mode: "until_done" }), answer, NOW)).toEqual({ wake: "answered", close: false });
    expect(judge(watch({ mode: "until_done" }), answer, NOW).state).toMatchObject({ seenIdleAt: NOW - 1000, movedAt: new Date(NOW) });
  });

  it("stays silent for an answer given before the prompt and while the session works", () => {
    expect(verdict(watch(), read("idle"), NOW)).toEqual({ wake: null, close: false });
    expect(verdict(watch(), read("running", { idleAt: NOW - 1000 }), NOW)).toEqual({ wake: null, close: false });
  });

  it("reports a stall once, and again only after new activity", () => {
    const activeAt = new Date(NOW - STALLED_AFTER_MS);
    const silent = read("running", { activeAt: activeAt.getTime() });
    const first = judge(watch({ activeAt }), silent, NOW);
    expect(first).toMatchObject({ wake: "stalled", close: false, state: { stallReported: true } });
    expect(verdict(watch({ activeAt, stallReported: true }), silent, NOW)).toEqual({ wake: null, close: false });
    expect(judge(watch({ activeAt, stallReported: true }), read("running"), NOW).state.stallReported).toBe(false);
  });

  it("never goes on forever", () => {
    const activeAt = new Date(NOW - QUIET_AFTER_MS);
    const over = { expiresAt: new Date(NOW) };
    expect(verdict(watch({ activeAt }), read("idle", { activeAt: 0 }), NOW)).toEqual({ wake: "quiet", close: true });
    expect(verdict(watch(over), read("running"), NOW)).toEqual({ wake: "expired", close: true });
    expect(verdict(watch({ ...over, mode: "until_done" }), read("idle", { idleAt: NOW }), NOW)).toEqual({ wake: "answered", close: true });
    expect(verdict(watch(over), { ok: false, reason: "access", text: "" }, NOW)).toEqual({ wake: "expired", close: true });
  });

  it("reports a prompt that was not accepted", () => {
    expect(verdict(watch({ mode: "until_done" }), read("failed"), NOW)).toEqual({ wake: "not_started", close: true });
  });

  it("waits out a lost connection but gives up on a session it can't read", () => {
    const lost: ReadResult = { ok: false, reason: "access", text: "expired" };
    const gone: ReadResult = { ok: false, reason: "tool", text: "not found" };
    expect(verdict(watch({ errors: MAX_ERRORS - 1 }), lost, NOW)).toEqual({ wake: null, close: false });
    expect(judge(watch(), gone, NOW)).toMatchObject({ wake: null, state: { errors: 1 } });
    expect(verdict(watch({ errors: MAX_ERRORS - 1 }), gone, NOW)).toEqual({ wake: "unreadable", close: true });
  });
});

describe("the update for Manfrod", () => {
  const session = { sessionId: "ses_1", title: "Deploy", goal: "Ship it", mode: "until_done" };

  it("is complete for every reason", () => {
    for (const reason of ["answered", "not_started", "stalled", "quiet", "expired", "unreadable"] as WakeReason[])
      for (const close of [true, false]) expect(wakePrompt(session, reason, close, read("idle"), "Answer")).not.toMatch(/\{\{|undefined/);
  });

  it("tells whether following goes on", () => {
    expect(wakePrompt(session, "answered", true, read("idle"), "A")).toContain("following it has ended");
    expect(wakePrompt(session, "answered", false, read("idle"), "A")).toContain("you keep following it until the goal is met");
  });
});

describe("AV Cloud tools", () => {
  it("get the follow fields only where work is started, and never pass them on", () => {
    expect(startsWork("avcloud", "coordinator_session_start")).toBe(true);
    expect(startsWork("avcloud", "coordinator_session_results")).toBe(false);
    expect(startsWork("custom", "coordinator_session_start")).toBe(false);
    const { inputSchema } = withWatchFields("Start.", { type: "object", properties: { prompt: {} }, required: ["prompt"] });
    expect(Object.keys(inputSchema.properties)).toEqual(["prompt", "watch", "watch_goal"]);
    expect(inputSchema.required).toEqual(["prompt", "watch", "watch_goal"]);
    expect(withoutWatchFields({ prompt: "x", watch: "once", watch_goal: "g" })).toEqual({ prompt: "x" });
  });
});
