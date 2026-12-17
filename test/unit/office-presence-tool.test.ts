import { beforeEach, describe, expect, it, vi } from "vitest";

const people = vi.hoisted(() => ({ resolvePerson: vi.fn() }));
const presence = vi.hoisted(() => ({ setPresence: vi.fn(async () => ({})), clearPresence: vi.fn(async () => true) }));
const absences = vi.hoisted(() => ({
  formatAbsenceRange: (start: string, end: string) => (start === end ? start : `${start}..${end}`),
  overlappingAbsences: vi.fn(async () => [] as { startDate: string; endDate: string; details?: string }[]),
  upsertAbsence: vi.fn(async () => ({ absence: { id: "a1" }, outcome: "created", freedDesks: [], refreshedPlans: [] })),
}));
const desks = vi.hoisted(() => ({ cancelReservationsForDate: vi.fn(async () => [] as string[]) }));
const accounts = vi.hoisted(() => ({ role: "user" }));

vi.mock("../../lib/people.ts", () => people);
vi.mock("../../lib/office/presence.ts", () => presence);
vi.mock("../../lib/absences.ts", () => absences);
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

  it("syncs leave ranges to absences", async () => {
    const out = await tool.execute({ dates: ["2026-11-23", "2026-11-24", "2026-11-27"], status: "leave", note: "urlop" }, ctx());
    expect(out).toContain("Saved: Natalia");
    expect(absences.upsertAbsence).toHaveBeenCalledTimes(2);
    expect(absences.upsertAbsence).toHaveBeenNthCalledWith(1, {
      userId: "natalia",
      startDate: "2026-11-23",
      endDate: "2026-11-24",
      kind: "off",
      details: "urlop",
      access: ["internal"],
      source: "office_presence",
    });
    expect(absences.upsertAbsence).toHaveBeenNthCalledWith(2, {
      userId: "natalia",
      startDate: "2026-11-27",
      endDate: "2026-11-27",
      kind: "off",
      details: "urlop",
      access: ["internal"],
      source: "office_presence",
    });
  });

  it("keeps a longer recorded absence untouched and still releases the desk when leave falls inside it", async () => {
    absences.overlappingAbsences.mockResolvedValueOnce([{ startDate: "2026-12-21", endDate: "2026-12-25", details: "urlop świąteczny" }]);
    desks.cancelReservationsForDate.mockResolvedValueOnce(["A1"]);
    const out = await tool.execute({ dates: ["2026-12-23"], status: "leave" }, ctx());
    expect(absences.upsertAbsence).not.toHaveBeenCalled();
    expect(desks.cancelReservationsForDate).toHaveBeenCalledWith("natalia", "2026-12-23");
    expect(out).toContain("A1 (2026-12-23)");
  });

  it("extends partially overlapping absences and keeps their details when no note is given", async () => {
    absences.overlappingAbsences.mockResolvedValueOnce([
      { startDate: "2026-12-18", endDate: "2026-12-21", details: "urlop świąteczny" },
      { startDate: "2026-12-23", endDate: "2026-12-28", details: "wyjazd" },
    ]);
    await tool.execute({ dates: ["2026-12-21", "2026-12-22", "2026-12-23"], status: "leave" }, ctx());
    expect(absences.upsertAbsence).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ startDate: "2026-12-18", endDate: "2026-12-28", details: "urlop świąteczny; wyjazd" }),
    );
  });

  it("warns on clear when an overlapping absence remains", async () => {
    absences.overlappingAbsences.mockResolvedValueOnce([{ startDate: "2026-11-23", endDate: "2026-11-25" }]);
    const out = await tool.execute({ dates: ["2026-11-23"], status: "clear" }, ctx());
    expect(out).toContain("still has recorded absence(s)");
    expect(out).toContain("2026-11-23..2026-11-25");
    expect(out).toContain("cancel-vacation");
  });
});
