import { beforeEach, describe, expect, it, vi } from "vitest";

const people = vi.hoisted(() => ({ resolvePerson: vi.fn() }));
const presence = vi.hoisted(() => ({ setPresence: vi.fn(async () => ({})), clearPresence: vi.fn(async () => true) }));
const absences = vi.hoisted(() => ({
  formatAbsenceRange: (start: string, end: string) => (start === end ? start : `${start}..${end}`),
  overlappingAbsences: vi.fn(async () => [] as { startDate: string; endDate: string }[]),
  addLeave: vi.fn(async () => [] as { id: string; endDate: string }[]),
}));
const followUpAbsence = vi.hoisted(() => vi.fn(async () => true));
const desks = vi.hoisted(() => ({ cancelReservationsForDate: vi.fn(async () => [] as string[]) }));
const accounts = vi.hoisted(() => ({ role: "user" }));

vi.mock("../../lib/people.ts", () => people);
vi.mock("../../lib/office/presence.ts", () => presence);
vi.mock("../../lib/absences.ts", () => absences);
vi.mock("../../agent/lib/absence-follow-up.ts", () => ({ followUpAbsence }));
vi.mock("../../lib/desks.ts", () => desks);
vi.mock("../../agent/lib/desk-plan.ts", () => ({ refreshNote: async () => "" }));
vi.mock("../../lib/accounts.ts", () => ({
  getUser: async (id: string) => ({ id, slackId: "UNAT", name: "Natalia", role: accounts.role }),
  isAdmin: (user: { role: string }) => user.role === "admin",
}));
vi.mock("../../lib/secrets.ts", () => ({
  runWithSecrets: (_use: unknown, input: unknown, run: (resolved: unknown) => Promise<unknown>) => run(input),
}));

const tool = (await import("../../agent/tools/set-office-presence.ts")).default as unknown as {
  execute: (input: unknown, ctx: unknown) => Promise<string>;
};
const ctx = (readableLevels = ["internal"]) => ({
  toolName: "set-office-presence",
  session: {
    id: "s",
    auth: { current: { principalId: "natalia", attributes: { userId: "natalia", kind: "slack", readableLevels } }, initiator: null },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  accounts.role = "user";
  people.resolvePerson.mockImplementation(async (name: string) =>
    name === "Natalia"
      ? { ok: true, user: { id: "natalia", slackId: "UNAT", name: "Natalia" } }
      : { ok: false, unknown: true, message: "?" },
  );
});

describe("set-office-presence", () => {
  it("refuses a non-admin setting someone else's presence without looking them up on Slack", async () => {
    expect(await tool.execute({ dates: ["2026-11-23"], status: "remote", person: "Odul" }, ctx())).toContain("Only admins");
    expect(people.resolvePerson).toHaveBeenCalledWith("Odul", { adopt: false });
    expect(presence.setPresence).not.toHaveBeenCalled();
  });

  it("lets a non-admin name themselves", async () => {
    expect(await tool.execute({ dates: ["2026-11-23"], status: "remote", person: "Natalia" }, ctx())).toContain("Saved");
    expect(presence.setPresence).toHaveBeenCalledWith("natalia", "2026-11-23", "remote", "chat", null);
  });

  it("lets an admin set it for a Slack member Manfrod has to add first", async () => {
    accounts.role = "admin";
    people.resolvePerson.mockResolvedValueOnce({ ok: true, user: { id: "odul", slackId: "UODUL", name: "Odul" } });
    expect(await tool.execute({ dates: ["2026-11-23"], status: "office", person: "Odul" }, ctx())).toContain("Saved: Odul");
    expect(people.resolvePerson).toHaveBeenCalledWith("Odul", { adopt: true });
  });

  it("refuses outside team channels", async () => {
    expect(await tool.execute({ dates: ["2026-11-23"], status: "office" }, ctx(["external/acme"]))).toContain("only available");
    expect(people.resolvePerson).not.toHaveBeenCalled();
  });

  it("records leave days, releases desks and starts one follow-up for all new absences of the caller", async () => {
    const added = [
      { id: "a1", endDate: "2099-12-23" },
      { id: "a2", endDate: "2099-12-30" },
    ];
    absences.addLeave.mockResolvedValueOnce([...added, { id: "past", endDate: "2020-01-01" }]);
    desks.cancelReservationsForDate.mockResolvedValueOnce(["A1"]);
    const out = await tool.execute({ dates: ["2099-12-23"], status: "leave", note: " urlop " }, ctx());
    expect(absences.addLeave).toHaveBeenCalledWith({
      userId: "natalia",
      dates: ["2099-12-23"],
      details: "urlop",
      source: "office_presence",
    });
    expect(followUpAbsence).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ userId: "natalia" }), added);
    expect(out).toContain("A1 (2099-12-23)");
    expect(out).toContain("Asked in the thread");
  });

  it("has nothing to follow up on for covered days and leaves an absence an admin records for someone else alone", async () => {
    followUpAbsence.mockResolvedValueOnce(false);
    expect(await tool.execute({ dates: ["2099-12-23"], status: "leave" }, ctx())).not.toContain("Asked in the thread");
    expect(followUpAbsence).toHaveBeenCalledExactlyOnceWith(expect.anything(), []);
    followUpAbsence.mockClear();
    accounts.role = "admin";
    people.resolvePerson.mockResolvedValueOnce({ ok: true, user: { id: "odul", slackId: "UODUL", name: "Odul" } });
    absences.addLeave.mockResolvedValueOnce([{ id: "a2", endDate: "2099-12-23" }]);
    await tool.execute({ dates: ["2099-12-23"], status: "leave", person: "Odul" }, ctx());
    expect(absences.addLeave).toHaveBeenCalledTimes(2);
    expect(followUpAbsence).not.toHaveBeenCalled();
  });

  it("warns on clear when an overlapping absence remains", async () => {
    absences.overlappingAbsences.mockResolvedValueOnce([{ startDate: "2026-11-23", endDate: "2026-11-25" }]);
    const out = await tool.execute({ dates: ["2026-11-23"], status: "clear" }, ctx());
    expect(out).toContain("still has recorded absence(s)");
    expect(out).toContain("2026-11-23..2026-11-25");
    expect(out).toContain("cancel-vacation");
  });
});
