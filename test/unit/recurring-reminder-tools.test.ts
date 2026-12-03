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
  updateRecurringReminder: vi.fn(async (_userId: string, reminder: { name: string }) => reminder),
  deleteRecurringReminder: vi.fn(
    async (userId: string, id: string) => store.reminders.find((r) => r.id === id && r.userId === userId) ?? null,
  ),
}));

vi.mock("../../lib/memory/reminders.ts", () => reminders);
vi.mock("../../lib/accounts.ts", () => ({
  getUser: async (id: string) => (id === "franek" ? { id, name: "Franciszek Madej" } : null),
}));
vi.mock("../../lib/secrets.ts", () => ({
  runWithSecrets: (_use: unknown, input: unknown, run: (resolved: unknown) => Promise<unknown>) => run(input),
}));

type Tool = { execute: (input: unknown, ctx: unknown) => Promise<string> };
const update = (await import("../../agent/tools/update-recurring-reminder.ts")).default as unknown as Tool;
const list = (await import("../../agent/tools/list-recurring-reminders.ts")).default as unknown as Tool;
const remove = (await import("../../agent/tools/delete-recurring-reminder.ts")).default as unknown as Tool;

const ctx = (userId: string) => ({
  toolName: "update-recurring-reminder",
  session: {
    id: "s",
    auth: {
      current: {
        principalId: userId,
        attributes: { userId, kind: "slack", readableLevels: ["internal"], writeAccess: ["internal"], channelId: "C1", threadTs: "1.1" },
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
    expect(await update.execute({ id: FRANEK_JOB, cron: "0 9 * * 1-5" }, ctx("franek"))).toBe("Updated recurring reminder 'ai_report'");
    expect(reminders.updateRecurringReminder).toHaveBeenCalledOnce();
  });

  it("refuses someone else's reminder and names its owner once", async () => {
    const result = await update.execute({ id: FRANEK_JOB, instructions: "y" }, ctx("natalia"));
    expect(result).toContain("belongs to Franciszek Madej");
    expect(result).toContain("only its owner can change or delete it");
    expect(reminders.updateRecurringReminder).not.toHaveBeenCalled();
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
