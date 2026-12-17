import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  reminders: new Map<
    string,
    { id: string; userId: string; name: string; cron: string; timezone: string; enabled: boolean; instructions: string }
  >(),
  users: new Map<string, { id: string; name: string; role: string }>(),
  proactiveThreadKey: null as string | null,
  records: [] as {
    id: string;
    reminderId: string;
    recordKey: string;
    label: string;
    status: string;
    data: Record<string, unknown>;
    updatedAt: Date;
    insertedAt: Date;
  }[],
  events: [] as {
    id: number;
    reminderId: string;
    recordKey: string | null;
    kind: string;
    summary: string;
    data: Record<string, unknown>;
    insertedAt: Date;
  }[],
  counts: [] as { kind: string; total: number }[],
  deletedIds: [] as { id: string }[],
}));

const dbMock = vi.hoisted(() => {
  const selectResult = (table: unknown, hasGroupBy: boolean) => {
    const name =
      (table as { [Symbol.toStringTag]?: string }) && String((table as Record<symbol, unknown>)[Symbol.for("drizzle:Name")] ?? "");
    if (name === "proactive_threads") return state.proactiveThreadKey ? [{ key: state.proactiveThreadKey }] : [];
    if (name === "recurring_job_records") return state.records;
    if (name === "recurring_job_events") return hasGroupBy ? state.counts : state.events;
    return [];
  };

  const makeSelect = () => ({
    from(table: unknown) {
      let grouped = false;
      const chain: Record<string, unknown> = {
        where: () => chain,
        orderBy: () => chain,
        limit: () => Promise.resolve(selectResult(table, grouped)),
        groupBy: () => {
          grouped = true;
          return chain;
        },
        then: (resolve: (value: unknown) => void) => Promise.resolve(selectResult(table, grouped)).then(resolve),
      };
      return chain;
    },
  });

  const makeInsert = (table: unknown) => ({
    values(values: Record<string, unknown>) {
      const name = String((table as Record<symbol, unknown>)[Symbol.for("drizzle:Name")] ?? "");
      const makeRecord = () => {
        const now = new Date("2026-12-17T10:00:00Z");
        const existing = state.records.find((r) => r.reminderId === values.reminderId && r.recordKey === values.recordKey);
        const saved = {
          id: existing?.id ?? `rec-${state.records.length + 1}`,
          reminderId: String(values.reminderId),
          recordKey: String(values.recordKey),
          label: String(values.label ?? existing?.label ?? ""),
          status: String(values.status ?? existing?.status ?? "active"),
          data: existing?.data ?? {},
          updatedAt: now,
          insertedAt: existing?.insertedAt ?? now,
        };
        if (existing) Object.assign(existing, saved);
        else state.records.push(saved);
        return [saved];
      };
      const makeEvent = () => {
        const logged = {
          id: state.events.length + 1,
          reminderId: String(values.reminderId),
          recordKey: (values.recordKey as string | null) ?? null,
          kind: String(values.kind),
          summary: String(values.summary),
          data: (values.data as Record<string, unknown>) ?? {},
          insertedAt: new Date("2026-12-17T10:05:00Z"),
        };
        state.events.unshift(logged);
        return [logged];
      };
      return {
        onConflictDoUpdate: () => ({ returning: async () => makeRecord() }),
        returning: async () => (name === "recurring_job_events" ? makeEvent() : makeRecord()),
      };
    },
  });

  return {
    select: () => makeSelect(),
    insert: (table: unknown) => makeInsert(table),
    delete: () => ({
      where: () => ({
        returning: async () => state.deletedIds,
      }),
    }),
  };
});

vi.mock("../../lib/db/index.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/db/index.ts")>();
  return { ...actual, db: dbMock };
});
vi.mock("../../lib/accounts.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/accounts.ts")>();
  return {
    ...actual,
    getUser: vi.fn(async (id: string) => state.users.get(id) ?? null),
  };
});
vi.mock("../../lib/memory/reminders.ts", () => ({
  getRecurringReminderById: vi.fn(async (id: string) => state.reminders.get(id) ?? null),
  getRecurringReminderByName: vi.fn(async (name: string) => [...state.reminders.values()].find((r) => r.name === name) ?? null),
}));
vi.mock("../../lib/secrets.ts", () => ({
  runWithSecrets: (_use: unknown, input: unknown, run: (resolved: unknown) => Promise<unknown>) => run(input),
}));

const { findJob, jobRecordsPrompt } = await import("../../lib/tasks/job-records.ts");
const { READ_ONLY_TOOLS } = await import("../../lib/rehearsal/guard.ts");

type Tool = { execute: (input: unknown, ctx: unknown) => Promise<string> };
const upsertTool = (await import("../../agent/tools/upsert-job-record.ts")).default as unknown as Tool;
const logTool = (await import("../../agent/tools/log-job-event.ts")).default as unknown as Tool;
const listTool = (await import("../../agent/tools/list-job-events.ts")).default as unknown as Tool;

const JOB_ID = "00000000-0000-4000-8000-000000000010";

const ctx = (userId: string, extra: Record<string, string> = {}) => ({
  toolName: "upsert-job-record",
  session: {
    id: "s1",
    auth: {
      current: {
        principalId: userId,
        attributes: {
          userId,
          kind: "slack",
          readableLevels: ["internal"],
          writeAccess: ["internal"],
          channelId: "D1",
          threadTs: "100.1",
          ...extra,
        },
      },
      initiator: null,
    },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  state.reminders = new Map([
    [
      JOB_ID,
      {
        id: JOB_ID,
        userId: "franek",
        name: "ai_usage",
        cron: "0 9 * * 1-5",
        timezone: "Europe/Warsaw",
        enabled: true,
        instructions: "Track AI usage",
      },
    ],
  ]);
  state.users = new Map([
    ["franek", { id: "franek", name: "Franciszek Madej", role: "member" }],
    ["natalia", { id: "natalia", name: "Natalia", role: "member" }],
    ["admin", { id: "admin", name: "Admin User", role: "admin" }],
  ]);
  state.proactiveThreadKey = `recurring:${JOB_ID}`;
  state.records = [];
  state.events = [];
  state.counts = [];
  state.deletedIds = [];
});

describe("job records access control and lookup", () => {
  it("allows only the owner and tells others, admins included, the same as for a missing job", async () => {
    expect((await findJob("franek", { reminderId: JOB_ID, sessionKey: null })).ok).toBe(true);
    const missing = await findJob("franek", { name: "no_such_job", reminderId: null, sessionKey: null });
    for (const user of ["natalia", "admin"]) {
      const denied = await findJob(user, { name: "ai_usage", reminderId: null, sessionKey: null });
      expect(denied).toEqual({ ok: false, error: expect.not.stringContaining("Franciszek") });
      expect(!denied.ok && !missing.ok && denied.error.replace("ai_usage", "no_such_job") === missing.error).toBe(true);
      expect((await findJob(user, { reminderId: JOB_ID, sessionKey: "D1:100.1" })).ok).toBe(false);
    }
  });

  it("resolves the current job from proactive_threads when reminderId is not passed", async () => {
    const found = await findJob("franek", { reminderId: null, sessionKey: "D1:100.1" });
    expect(found.ok).toBe(true);
    if (found.ok) expect(found.reminder.id).toBe(JOB_ID);
  });

  it("returns an error when not in a recurring job thread and no name is given", async () => {
    state.proactiveThreadKey = null;
    const found = await findJob("franek", { reminderId: null, sessionKey: "D1:100.1" });
    expect(found.ok).toBe(false);
    if (!found.ok) expect(found.error).toContain("reminder_name");
  });
});

describe("job records tools", () => {
  it("upserts and deletes records for owner, and refuses non-owners", async () => {
    const saved = await upsertTool.execute(
      { record_key: "victoria", label: "Victoria", status: "active", data: { reset_day: "Friday" } },
      ctx("franek", { recurringReminderId: JOB_ID }),
    );
    expect(saved).toContain("Saved in 'ai_usage'");
    expect(saved).toContain("victoria");

    const denied = await upsertTool.execute({ reminder_name: "ai_usage", record_key: "victoria", status: "done" }, ctx("natalia"));
    expect(denied).toContain("has no recurring job");

    state.deletedIds = [{ id: "rec-1" }];
    const removed = await upsertTool.execute({ record_key: "victoria", delete: true }, ctx("franek", { recurringReminderId: JOB_ID }));
    expect(removed).toContain("Removed record 'victoria'");
  });

  it("logs and lists events with counts, and registers list-job-events as read-only", async () => {
    expect(READ_ONLY_TOOLS.has("list-job-events")).toBe(true);
    expect(READ_ONLY_TOOLS.has("upsert-job-record")).toBe(false);
    expect(READ_ONLY_TOOLS.has("log-job-event")).toBe(false);

    const logged = await logTool.execute(
      { record_key: "victoria", kind: "asked", summary: "Asked about Claude usage", data: { pct: 62 } },
      ctx("franek", { recurringReminderId: JOB_ID }),
    );
    expect(logged).toContain("Logged 'asked' for victoria in 'ai_usage'");

    const deniedLog = await logTool.execute({ reminder_name: "ai_usage", kind: "asked", summary: "Sneaky" }, ctx("natalia"));
    expect(deniedLog).toContain("has no recurring job");

    state.counts = [{ kind: "asked", total: 1 }];
    const listed = await listTool.execute({ record_key: "victoria" }, ctx("franek", { recurringReminderId: JOB_ID }));
    expect(listed).toContain("Events for 'ai_usage', victoria: 1 in total (asked: 1)");
    expect(listed).toContain("Asked about Claude usage");

    const deniedList = await listTool.execute({ reminder_name: "ai_usage" }, ctx("natalia"));
    expect(deniedList).toContain("has no recurring job");
  });
});

describe("jobRecordsPrompt", () => {
  it("injects saved records and latest events for a recurring job thread", async () => {
    state.records = [
      {
        id: "r1",
        reminderId: JOB_ID,
        recordKey: "victoria",
        label: "Victoria",
        status: "active",
        data: { reset: "Thu 14:00" },
        updatedAt: new Date("2026-12-17T09:00:00Z"),
        insertedAt: new Date("2026-12-10T09:00:00Z"),
      },
    ];
    state.events = [
      {
        id: 1,
        reminderId: JOB_ID,
        recordKey: "victoria",
        kind: "replied",
        summary: "Reported 65%",
        data: { pct: 65 },
        insertedAt: new Date("2026-12-17T09:30:00Z"),
      },
    ];

    const prompt = await jobRecordsPrompt("D1:100.1", null, "franek");
    expect(prompt).toContain("[Job state records]");
    expect(prompt).toContain("ai_usage");
    expect(prompt).toContain("victoria");
    expect(prompt).toContain("Reported 65%");
  });

  it("shows records only to the owner and marks them private in a channel", async () => {
    expect(await jobRecordsPrompt("D1:100.1", JOB_ID, "admin")).toBe("");
    expect(await jobRecordsPrompt("C1:100.1", null, "natalia")).toBe("");
    expect(await jobRecordsPrompt("C1:100.1", null, "franek")).toContain("don't repeat or hint");
    expect(await jobRecordsPrompt("D1:100.1", null, "franek")).not.toContain("don't repeat or hint");
    expect(await listTool.execute({}, ctx("franek", { channelId: "C1" }))).toContain("don't repeat or hint");
    for (const tool of [upsertTool, logTool, listTool]) {
      const input = { reminder_name: "ai_usage", record_key: "victoria", kind: "asked", summary: "x" };
      expect(await tool.execute(input, ctx("admin"))).toContain("has no recurring job");
    }
  });

  it("returns empty string outside recurring job threads", async () => {
    state.proactiveThreadKey = null;
    expect(await jobRecordsPrompt("C1:999.1", null, "franek")).toBe("");
  });
});
