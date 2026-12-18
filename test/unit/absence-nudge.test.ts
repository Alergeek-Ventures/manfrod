import { beforeEach, describe, expect, it, vi } from "vitest";

const run = vi.hoisted(() => vi.fn(async (_nudge: { context: string; period: string }) => true));
const callTool = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ ok: true, value: [] })));
const calendar = vi.hoisted(() => [
  { start: "2031-01-03T10:00:00+01:00", summary: "Friday sync" },
  { start: "2031-01-08T10:00:00+01:00", summary: "Wednesday planning" },
]);

vi.mock("../../lib/accounts.ts", () => ({ getUser: async () => ({ id: "u1", slackDmChannelId: "D1" }) }));
vi.mock("../../lib/db/index.ts", () => ({
  db: { select: () => ({ from: () => ({ where: async () => [] }) }) },
  tables: { channelMappings: {}, projectMemberships: {}, projects: {} },
}));
vi.mock("../../lib/desks.ts", () => ({
  listUserReservations: async () => [
    { date: "2031-01-08", desk: { label: "WED1" } },
    { date: "2031-01-10", desk: { label: "FRI1" } },
  ],
}));
vi.mock("../../lib/holidays.ts", () => ({ describePeriod: String, upcomingPeriods: async () => ({ ok: true, value: [] }) }));
vi.mock("../../lib/mcp/client.ts", () => ({ callTool, formatResult: JSON.stringify }));
vi.mock("../../lib/nudges/compose.ts", () => ({ run }));
vi.mock("../../lib/nudges/signals.ts", () => ({
  describeMeetings: (events: { summary: string }[]) => events.map((event) => event.summary).join("\n"),
  firmowidAccess: async () => ({ mcpUrl: "https://firmowid.test", token: "t" }),
  meetings: async (_userId: string, from: string, to: string) => calendar.filter((event) => event.start >= from && event.start < to),
}));
vi.mock("../../lib/nudges/store.ts", () => ({ handled: async () => false, isEnabled: async () => true }));

const { runAbsenceFollowUp } = await import("../../lib/nudges/absence.ts");

const fridays = { userId: "u1", startDate: "2031-01-03", endDate: "2031-01-10", working: false, details: "wolne piątki" };
const checked = () => callTool.mock.calls.map((call) => (call[3] as { input: unknown }).input);

beforeEach(() => vi.clearAllMocks());

describe("runAbsenceFollowUp", () => {
  it("covers only the exact days of separate absences, not the days between them", async () => {
    const ranges = [
      { startDate: "2031-01-03", endDate: "2031-01-03" },
      { startDate: "2031-01-10", endDate: "2031-01-10" },
    ];
    expect(await runAbsenceFollowUp({ ...fridays, ranges })).toBe(true);
    const { context } = run.mock.calls[0][0];
    expect(context).toContain("Absence: 2031-01-03..2031-01-03, 2031-01-10..2031-01-10");
    expect(context).not.toContain("2031-01-03..2031-01-10");
    expect(context).toContain("FRI1");
    expect(context).toContain("Friday sync");
    expect(context).not.toContain("WED1");
    expect(context).not.toContain("Wednesday planning");
    expect(checked()).toEqual([
      { start_date: "2031-01-03", end_date: "2031-01-03" },
      { start_date: "2031-01-10", end_date: "2031-01-10" },
    ]);
  });

  it("uses the whole period for an event without ranges", async () => {
    await runAbsenceFollowUp(fridays);
    const { context, period } = run.mock.calls[0][0];
    expect(period).toBe("2031-01-03..2031-01-10");
    expect(context).toContain("WED1");
    expect(context).toContain("Wednesday planning");
    expect(checked()).toEqual([{ start_date: "2031-01-03", end_date: "2031-01-10" }]);
  });

  it("skips follow-up nudges for working_away trips", async () => {
    expect(await runAbsenceFollowUp({ ...fridays, working: true, details: "delegacja do Krakowa" })).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });
});
