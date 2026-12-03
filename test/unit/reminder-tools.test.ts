import { beforeEach, describe, expect, it, vi } from "vitest";

type Job = { id: number; kind: string; scheduledAt: Date; args: Record<string, string> };

const store = vi.hoisted(() => ({ jobs: [] as Job[] }));

const jobsLib = vi.hoisted(() => ({
  getJob: vi.fn(async (id: number) => store.jobs.find((job) => job.id === id) ?? null),
  cancelJob: vi.fn(async () => {}),
  listPendingJobs: vi.fn(async () => store.jobs),
  enqueue: vi.fn(async (_kind: string, args: Record<string, string>) => ({ job: { id: 99, args } })),
}));

vi.mock("../../lib/jobs/index.ts", () => jobsLib);
vi.mock("../../lib/secrets.ts", () => ({
  runWithSecrets: (_use: unknown, input: unknown, run: (resolved: unknown) => Promise<unknown>) => run(input),
}));

type Tool = { execute: (input: unknown, ctx: unknown) => Promise<string> };
const cancel = (await import("../../agent/tools/cancel-reminder.ts")).default as unknown as Tool;
const list = (await import("../../agent/tools/list-reminders.ts")).default as unknown as Tool;
const followup = (await import("../../agent/tools/schedule-followup-check.ts")).default as unknown as Tool;
const { dmThread } = await import("../../agent/lib/reminders.ts");

const ctx = (userId: string, channelId = "D1", threadTs = "1800000000.000100") => ({
  toolName: "cancel-reminder",
  session: {
    id: "s",
    auth: {
      current: {
        principalId: userId,
        attributes: { userId, kind: "slack", readableLevels: ["internal"], writeAccess: ["internal"], channelId, threadTs },
      },
      initiator: null,
    },
  },
});

const at = new Date("2026-12-03T08:00:00Z");

beforeEach(() => {
  vi.clearAllMocks();
  store.jobs = [
    { id: 1, kind: "trigger", scheduledAt: at, args: { trigger_id: "reminder_1", user_id: "mirek", message: "ONS-191" } },
    { id: 2, kind: "trigger", scheduledAt: at, args: { trigger_id: "followup_2", user_id: "mirek", prompt: "check ONS-191 again" } },
    { id: 3, kind: "task_check", scheduledAt: at, args: { task_id: "t" } },
  ];
});

describe("cancel-reminder", () => {
  it("cancels the person's own reminder or follow-up check", async () => {
    expect(await cancel.execute({ id: 2 }, ctx("mirek"))).toBe("Reminder #2 cancelled.");
    expect(jobsLib.cancelJob).toHaveBeenCalledWith(2);
  });

  it("refuses someone else's reminder and jobs that aren't reminders", async () => {
    expect(await cancel.execute({ id: 1 }, ctx("kamil"))).toBe("No reminder #1 of this person to cancel.");
    expect(await cancel.execute({ id: 3 }, ctx("mirek"))).toBe("No reminder #3 of this person to cancel.");
    expect(await cancel.execute({ id: 404 }, ctx("mirek"))).toBe("No reminder #404 of this person to cancel.");
    expect(jobsLib.cancelJob).not.toHaveBeenCalled();
  });
});

describe("list-reminders", () => {
  it("shows follow-up checks next to reminders", async () => {
    store.jobs = store.jobs.slice(0, 2);
    const result = await list.execute({}, ctx("mirek"));
    expect(result).toContain("#1 at 2026-12-03 08:00:00Z: ONS-191");
    expect(result).toContain("#2 at 2026-12-03 08:00:00Z (your follow-up check): check ONS-191 again");
  });
});

describe("schedule-followup-check", () => {
  it("remembers the DM thread it was scheduled from", async () => {
    await followup.execute({ instructions: "check", at: "2999-01-01T00:00:00Z" }, ctx("mirek", "D1", "1800000000.000100"));
    expect(jobsLib.enqueue.mock.calls[0][1]).toMatchObject({ dm_channel_id: "D1", dm_thread_ts: "1800000000.000100" });
  });
});

describe("dmThread", () => {
  it("only keeps DM threads", () => {
    expect(dmThread({ channel: "D1", threadTs: null, ts: "1.2" })).toEqual({ dm_channel_id: "D1", dm_thread_ts: "1.2" });
    expect(dmThread({ channel: "C1", threadTs: "1.1", ts: "1.2" })).toEqual({});
    expect(dmThread({ channel: null, threadTs: null, ts: null })).toEqual({});
  });
});
