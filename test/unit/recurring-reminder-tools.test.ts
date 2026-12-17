import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({
  reminders: [] as { id: string; userId: string; name: string; cron: string; timezone: string; enabled: boolean; instructions: string }[],
}));

const reminders = vi.hoisted(() => ({
  getRecurringReminder: vi.fn(
    async (userId: string, id: string) => store.reminders.find((r) => r.id === id && r.userId === userId) ?? null,
  ),
  getRecurringReminderById: vi.fn(async (id: string) => store.reminders.find((r) => r.id === id) ?? null),
  listRecurringReminders: vi.fn(async (userId: string) => store.reminders.filter((r) => r.userId === userId)),
  updateRecurringReminder: vi.fn(async (_userId: string, reminder: object, attrs: object) => ({ ...reminder, ...attrs })),
  createRecurringReminder: vi.fn(async (userId: string, attrs: object) => ({ id: "new", userId, timezone: "Europe/Warsaw", ...attrs })),
  deleteRecurringReminder: vi.fn(
    async (userId: string, id: string) => store.reminders.find((r) => r.id === id && r.userId === userId) ?? null,
  ),
}));

vi.mock("../../lib/memory/reminders.ts", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../lib/memory/reminders.ts")>();
  return {
    ...reminders,
    maxRunsPerDay: original.maxRunsPerDay,
    frequencyError: original.frequencyError,
    MAX_RUNS_PER_DAY: original.MAX_RUNS_PER_DAY,
  };
});
vi.mock("../../lib/accounts.ts", () => ({
  getUser: async (id: string) => (id === "franek" ? { id, name: "Franciszek Madej" } : null),
}));
vi.mock("../../lib/secrets.ts", () => ({
  runWithSecrets: (_use: unknown, input: unknown, run: (resolved: unknown) => Promise<unknown>) => run(input),
}));

type Tool = { execute: (input: unknown, ctx: unknown) => Promise<string> };
const update = (await import("../../agent/tools/update-recurring-reminder.ts")).default as unknown as Tool;
const create = (await import("../../agent/tools/create-recurring-reminder.ts")).default as unknown as Tool;
const list = (await import("../../agent/tools/list-recurring-reminders.ts")).default as unknown as Tool;
const remove = (await import("../../agent/tools/delete-recurring-reminder.ts")).default as unknown as Tool;

const ctx = (userId: string, kind = "slack") => ({
  toolName: "update-recurring-reminder",
  session: {
    id: "s",
    auth: {
      current: {
        principalId: userId,
        attributes: { userId, kind, readableLevels: ["internal"], writeAccess: ["internal"], channelId: "C1", threadTs: "1.1" },
      },
      initiator: null,
    },
  },
});

const FRANEK_JOB = "00000000-0000-4000-8000-000000000001";

beforeEach(() => {
  vi.clearAllMocks();
  store.reminders = [
    {
      id: FRANEK_JOB,
      userId: "franek",
      name: "ai_report",
      cron: "0 10 * * 1-5",
      timezone: "Europe/Warsaw",
      enabled: true,
      instructions: "x",
    },
  ];
});

describe("update-recurring-reminder", () => {
  it("lets the owner update their reminder", async () => {
    expect(await update.execute({ id: FRANEK_JOB, cron: "0 9 * * 1-5" }, ctx("franek"))).toBe("Updated recurring reminder 'ai_report'.");
    expect(reminders.updateRecurringReminder).toHaveBeenCalledOnce();
  });

  it("refuses someone else's reminder and names its owner once", async () => {
    const result = await update.execute({ id: FRANEK_JOB, instructions: "y" }, ctx("natalia"));
    expect(result).toContain("belongs to Franciszek Madej");
    expect(result).toContain("only its owner can change or delete it");
    expect(reminders.updateRecurringReminder).not.toHaveBeenCalled();
  });

  it("refuses a schedule that runs more than four times a day and points to follow-ups", async () => {
    reminders.updateRecurringReminder.mockClear();
    const result = await update.execute({ id: FRANEK_JOB, cron: "0 8-20 * * *" }, ctx("franek"));
    expect(result).toContain("Failed to update recurring reminder");
    expect(result).toContain("up to 13 times a day");
    expect(result).toContain("schedule-followup-check");
    expect(reminders.updateRecurringReminder).not.toHaveBeenCalled();
  });

  it("adds no note to a daily schedule", async () => {
    expect(await update.execute({ id: FRANEK_JOB, instructions: "y" }, ctx("franek"))).toBe("Updated recurring reminder 'ai_report'.");
  });

  it("still says not found for an unknown reminder", async () => {
    const missing = "00000000-0000-4000-8000-000000000002";
    expect(await update.execute({ id: missing, enabled: false }, ctx("franek"))).toBe(`Recurring reminder not found: ${missing}`);
  });
});

describe("list-recurring-reminders", () => {
  it("lists only the caller's own reminders", async () => {
    expect(await list.execute({}, ctx("natalia"))).toBe("This person owns no recurring reminders.");
    expect(await list.execute({}, ctx("franek"))).toContain("ai_report");
  });
});

describe("delete-recurring-reminder", () => {
  it("refuses someone else's reminder and names its owner", async () => {
    const result = await remove.execute({ id: FRANEK_JOB }, ctx("natalia"));
    expect(result).toContain("belongs to Franciszek Madej");
  });

  it("deletes the caller's own reminder", async () => {
    expect(await remove.execute({ id: FRANEK_JOB }, ctx("franek"))).toContain("Deleted recurring reminder 'ai_report'");
  });
});

describe("create-recurring-reminder", () => {
  it("refuses direct creation in a live Slack conversation and points to propose-job", async () => {
    const result = await create.execute({ name: "brief", cron: "0 8 * * *", instructions: "x" }, ctx("franek", "slack"));
    expect(result).toContain("propose-job");
    expect(reminders.createRecurringReminder).not.toHaveBeenCalled();
  });

  it("refuses a schedule that runs more than four times a day and creates a daily one in background runs", async () => {
    const frequent = await create.execute({ name: "usage", cron: "0 9-17 * * 1-5", instructions: "x" }, ctx("franek", "trigger"));
    expect(frequent).toContain("Failed to create recurring reminder");
    expect(frequent).toContain("up to 9 times a day");
    const daily = await create.execute({ name: "brief", cron: "0 8 * * *", instructions: "x" }, ctx("franek", "trigger"));
    expect(daily).toBe("Created recurring reminder 'brief' with cron '0 8 * * *' (Europe/Warsaw).");
  });

  it("returns the validation error for a schedule faster than hourly", async () => {
    reminders.createRecurringReminder.mockRejectedValueOnce(new Error("cron: runs more often than once an hour"));
    expect(await create.execute({ name: "spam", cron: "0,30 8 * * *", instructions: "x" }, ctx("franek", "trigger"))).toContain(
      "once an hour",
    );
  });
});
