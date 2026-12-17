import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  deliverProactive: vi.fn(async (..._args: unknown[]) => ({ ok: true }) as { ok: true } | { ok: false; error: string }),
  continueProactive: vi.fn(async (..._args: unknown[]) => ({ ok: true }) as { ok: true } | { ok: false; error: string }),
  getRecurringReminder: vi.fn(async (userId: string, id: string) => ({
    id,
    userId,
    name: "ai_subscription_usage_report",
    instructions: "DM people whose limit resets soon, otherwise no-reply.",
    enabled: true,
  })),
  systemUserId: vi.fn(async () => "sys-skill-runner"),
  readOnlyAccess: vi.fn(async () => ({ readableLevels: ["internal", "external/all"], writeAccess: ["internal"] })),
  sendToSlack: vi.fn(async () => ({})),
  isEnabled: vi.fn(async () => true),
  isAbsent: vi.fn(async () => false),
  getConnection: vi.fn(async () => null),
}));

vi.mock("../../lib/proactive.ts", () => ({ deliverProactive: mocks.deliverProactive, continueProactive: mocks.continueProactive }));
vi.mock("../../lib/memory/reminders.ts", () => ({ getRecurringReminder: mocks.getRecurringReminder }));
vi.mock("../../lib/memory/access.ts", () => ({ readOnlyAccess: mocks.readOnlyAccess }));
vi.mock("../../lib/routines.ts", () => ({
  get: (name: string) => ({
    name,
    description: "Evening check",
    body: "Check the session",
    channel: name === "leave-digest" ? "C_OFFICE" : null,
  }),
}));
vi.mock("../../lib/accounts.ts", () => ({ getUser: vi.fn(), systemUserId: mocks.systemUserId }));
vi.mock("../../lib/firmowid.ts", () => ({}));
vi.mock("../../lib/kalafiornia.ts", () => ({}));
vi.mock("../../lib/mcp/index.ts", () => ({ builtinProviders: () => [], getConnection: mocks.getConnection }));
vi.mock("../../lib/nudges/store.ts", () => ({ isEnabled: mocks.isEnabled }));
vi.mock("../../lib/nudges/signals.ts", () => ({ isAbsent: mocks.isAbsent }));
vi.mock("../../lib/tasks/run.ts", () => ({ runTaskCheck: vi.fn() }));
vi.mock("../../lib/inngest/runtime.ts", () => ({ agentRuntime: () => ({ sendToSlack: mocks.sendToSlack }) }));

const { executeJob, runSkill, JobError } = await import("../../lib/jobs/execute.ts");

const job = (kind: string, args: Record<string, string>) => ({ id: "j1", kind, args }) as never;

beforeEach(() => vi.clearAllMocks());

describe("jobs Manfrod runs on its own", () => {
  it("runs every firing of a recurring reminder under the reminder's key", async () => {
    await executeJob(job("trigger", { recurring_reminder_id: "bb0d57cb", user_id: "franek" }));
    await executeJob(job("trigger", { recurring_reminder_id: "bb0d57cb", user_id: "franek" }));
    expect(mocks.deliverProactive).toHaveBeenCalledTimes(2);
    for (const [userId, prompt, options] of mocks.deliverProactive.mock.calls) {
      expect(userId).toBe("franek");
      expect(prompt).toContain("[Recurring Reminder: ai_subscription_usage_report]");
      expect(options).toEqual({ kind: "trigger", key: "recurring:bb0d57cb", attributes: { recurringReminderId: "bb0d57cb" } });
    }
  });

  it("runs a one-time reminder the person asked for outside the budget", async () => {
    await executeJob(job("trigger", { trigger_id: "t2", user_id: "franek", prompt: "przerwa" }));
    expect(mocks.deliverProactive).toHaveBeenCalledWith("franek", "przerwa", { kind: "trigger", key: "trigger:t2", capped: false });
  });

  it("gives a follow-up scheduled from a recurring job that job's records", async () => {
    await executeJob(job("trigger", { trigger_id: "t3", user_id: "franek", prompt: "check", job_reminder_id: "r1" }));
    expect(mocks.deliverProactive).toHaveBeenCalledWith("franek", "check", {
      kind: "trigger",
      key: "trigger:t3",
      capped: false,
      attributes: { recurringReminderId: "r1" },
    });
  });

  it("keeps a follow-up in its DM thread under the trigger's key", async () => {
    await executeJob(job("trigger", { trigger_id: "t1", user_id: "franek", prompt: "check", dm_channel_id: "D1", dm_thread_ts: "5.1" }));
    expect(mocks.continueProactive).toHaveBeenCalledWith(
      "franek",
      "check",
      { channelId: "D1", threadTs: "5.1" },
      { kind: "trigger", key: "trigger:t1", capped: false },
    );
  });

  it("runs a person's routine lazily under the routine's key", async () => {
    await runSkill("firmowid-session-check", "franek", "Sesja trwa od 9:00");
    expect(mocks.deliverProactive).toHaveBeenCalledWith("franek", "Check the session", {
      kind: "skill_user",
      key: "skill:firmowid-session-check",
      titleSource: "Sesja trwa od 9:00",
      attributes: { skillName: "firmowid-session-check" },
    });
  });

  it("gives channel routines the channel's memory access", async () => {
    await runSkill("leave-digest", null);
    expect(mocks.readOnlyAccess).toHaveBeenCalledWith("sys-skill-runner", "C_OFFICE");
    expect(mocks.sendToSlack).toHaveBeenCalledWith(
      { channelId: "C_OFFICE" },
      "Check the session",
      expect.objectContaining({
        attributes: expect.objectContaining({
          channelId: "C_OFFICE",
          readableLevels: ["internal", "external/all"],
          writeAccess: ["internal"],
        }),
      }),
    );
  });

  it("fails the job when the person has no DM", async () => {
    mocks.deliverProactive.mockResolvedValueOnce({ ok: false, error: "no_dm_channel" });
    await expect(runSkill("firmowid-session-check", "franek")).rejects.toBeInstanceOf(JobError);
  });

  it("skips Firmowid morning and evening check-ins when firmowid_checkins is disabled or the person is away", async () => {
    mocks.isEnabled.mockResolvedValueOnce(false);
    await executeJob(job("firmowid_session_check", { user_id: "franek", date: "2026-12-17" }));
    expect(mocks.isEnabled).toHaveBeenCalledWith("franek", "firmowid_checkins");
    expect(mocks.getConnection).not.toHaveBeenCalled();

    mocks.isEnabled.mockResolvedValueOnce(true);
    mocks.isAbsent.mockResolvedValueOnce(true);
    await executeJob(job("firmowid_morning_session_check", { user_id: "franek", date: "2026-12-17" }));
    expect(mocks.isAbsent).toHaveBeenCalledWith("franek", "2026-12-17");
    expect(mocks.getConnection).not.toHaveBeenCalled();
  });
});
