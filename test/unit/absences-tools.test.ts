import { beforeEach, describe, expect, it, vi } from "vitest";

const recorded = vi.hoisted(() => (overrides: Record<string, unknown> = {}) => ({
  id: "abs-1",
  userId: "u1",
  startDate: "2026-12-23",
  endDate: "2026-12-24",
  kind: "off",
  details: "urlop",
  access: ["internal"],
  ...overrides,
}));

const accountsMock = vi.hoisted(() => ({
  getUser: vi.fn(async (id: string) => ({ id, name: "Kamil Marczak", slackId: "U1", role: "member", banned: false })),
  isAdmin: vi.fn((user: { role?: string | null } | null | undefined) => user?.role === "admin"),
  isSystemUser: vi.fn((user: { slackId?: string | null }) => Boolean(user.slackId?.startsWith("system:"))),
  listUsers: vi.fn(async () => [
    { id: "u1", name: "Kamil Marczak", slackId: "U1", role: "member", banned: false },
    { id: "u2", name: "Konrad Guzek", slackId: "U2", role: "member", banned: false },
    { id: "u3", name: "Szymon Kowaliński", slackId: "U3", role: "member", banned: false },
  ]),
}));

const absencesMock = vi.hoisted(() => ({
  absenceKindLabel: (kind: string) => (kind === "working_away" ? "praca poza biurem" : "urlop/wolne"),
  formatAbsenceRange: (start: string, end: string) => (start === end ? start : `${start}..${end}`),
  listAbsences: vi.fn(async () => [] as Record<string, unknown>[]),
  overlappingAbsences: vi.fn(async () => [] as Record<string, unknown>[]),
  upsertAbsence: vi.fn(async () => ({
    absence: recorded(),
    outcome: "created" as "created" | "replaced",
    freedDesks: [] as string[],
    refreshedPlans: [] as string[],
  })),
  deleteAbsences: vi.fn(async () => ({ deleted: [] as Record<string, unknown>[], refreshedPlans: [] as string[] })),
}));

const holidaysMock = vi.hoisted(() => ({
  listHolidayPlans: vi.fn(async () => [] as Record<string, unknown>[]),
}));

const peopleMock = vi.hoisted(() => ({
  resolvePerson: vi.fn(),
}));

const classifierMock = vi.hoisted(() => ({
  postAbsenceEscalation: vi.fn(async () => true),
}));

const pendingMock = vi.hoisted(() => ({ settleMessage: vi.fn(async () => {}) }));

const inngestMock = vi.hoisted(() => ({
  EVENTS: { absenceAsked: "manfrod/absence.asked", absenceRecorded: "manfrod/absence.recorded" },
  sendEvent: vi.fn(async () => true),
}));

vi.mock("../../lib/accounts.ts", () => accountsMock);
vi.mock("../../lib/absences.ts", () => absencesMock);
vi.mock("../../lib/holidays.ts", () => holidaysMock);
vi.mock("../../lib/people.ts", () => peopleMock);
vi.mock("../../lib/memory/classifier.ts", () => classifierMock);
vi.mock("../../lib/memory/pending.ts", () => pendingMock);
vi.mock("../../lib/inngest/client.ts", () => inngestMock);
vi.mock("../../agent/lib/vacation.ts", () => ({
  absenceNote: async (_userId: string, start: string, end: string, working: boolean, details?: string) =>
    `${working ? "praca poza biurem" : "urlop"} ${start}..${end}${details ? `: ${details}` : ""}`,
}));
vi.mock("../../lib/secrets.ts", () => ({
  runWithSecrets: (_use: unknown, input: unknown, run: (resolved: unknown) => Promise<unknown>) => run(input),
}));

const { followUpAbsence } = await import("../../agent/lib/absence-follow-up.ts");

type Tool = { execute: (input: unknown, ctx: unknown) => Promise<string> };
const listAbsencesTool = (await import("../../agent/tools/list-absences.ts")).default as unknown as Tool;
const reportVacationTool = (await import("../../agent/tools/report-vacation.ts")).default as unknown as Tool;
const cancelVacationTool = (await import("../../agent/tools/cancel-vacation.ts")).default as unknown as Tool;

const ctx = (
  overrides: {
    readableLevels?: string[];
    writeAccess?: string[];
    channelId?: string;
    messageTs?: string | null;
    threadTs?: string | null;
  } = {},
) => ({
  toolName: "test",
  session: {
    id: "s",
    auth: {
      current: {
        principalId: "u1",
        attributes: {
          userId: "u1",
          slackUserId: "U1",
          kind: "slack",
          readableLevels: overrides.readableLevels ?? ["private/u1", "internal", "external/all"],
          writeAccess: overrides.writeAccess ?? ["private/u1"],
          channelId: overrides.channelId ?? "D1",
          threadTs: overrides.threadTs ?? "1700000000.000100",
          ...(overrides.messageTs === null ? {} : { messageTs: overrides.messageTs ?? "1700000000.000100" }),
        },
      },
      initiator: null,
    },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  absencesMock.listAbsences.mockResolvedValue([]);
  absencesMock.overlappingAbsences.mockResolvedValue([]);
  absencesMock.upsertAbsence.mockResolvedValue({
    absence: recorded(),
    outcome: "created",
    freedDesks: [],
    refreshedPlans: [],
  });
  absencesMock.deleteAbsences.mockResolvedValue({ deleted: [], refreshedPlans: [] });
  holidaysMock.listHolidayPlans.mockResolvedValue([]);
  accountsMock.getUser.mockResolvedValue({ id: "u1", name: "Kamil Marczak", slackId: "U1", role: "member", banned: false });
  accountsMock.listUsers.mockResolvedValue([
    { id: "u1", name: "Kamil Marczak", slackId: "U1", role: "member", banned: false },
    { id: "u2", name: "Konrad Guzek", slackId: "U2", role: "member", banned: false },
    { id: "u3", name: "Szymon Kowaliński", slackId: "U3", role: "member", banned: false },
  ]);
});

describe("list-absences", () => {
  it("passes readableLevels to listAbsences and formats full names and kinds", async () => {
    absencesMock.listAbsences.mockResolvedValueOnce([
      {
        id: "a1",
        userId: "u1",
        userName: "Jan Kowalski",
        userSlackId: "U1",
        startDate: "2026-12-23",
        endDate: "2026-12-30",
        kind: "off",
        details: "urlop świąteczny",
        access: ["internal", "external/all"],
      },
      {
        id: "a2",
        userId: "u2",
        userName: "Anna Nowak",
        userSlackId: "U2",
        startDate: "2026-12-28",
        endDate: "2026-12-28",
        kind: "working_away",
        details: "u klienta",
        access: ["internal"],
      },
    ]);

    const out = await listAbsencesTool.execute({ from: "2026-12-20", to: "2026-12-31" }, ctx());
    expect(absencesMock.listAbsences).toHaveBeenCalledWith(["private/u1", "internal", "external/all"], {
      userId: undefined,
      from: "2026-12-20",
      to: "2026-12-31",
    });
    expect(out).toContain("Jan Kowalski: 2026-12-23..2026-12-30 (urlop/wolne — urlop świąteczny)");
    expect(out).toContain("Anna Nowak: 2026-12-28 (praca poza biurem — u klienta)");
  });

  it("isolates holiday plans from external client channels", async () => {
    holidaysMock.listHolidayPlans.mockResolvedValueOnce([
      { userId: "u1", userName: "Jan Kowalski", userSlackId: "U1", period: "2026-12-24", status: "off", note: "urlop" },
    ]);

    const clientOut = await listAbsencesTool.execute(
      { from: "2026-12-20", include_holiday_plans: true },
      ctx({ readableLevels: ["external/acme", "external/all"] }),
    );
    expect(holidaysMock.listHolidayPlans).not.toHaveBeenCalled();
    expect(clientOut).toBe("No absences found for that query.");

    const internalOut = await listAbsencesTool.execute({ from: "2026-12-20", include_holiday_plans: true }, ctx());
    expect(holidaysMock.listHolidayPlans).toHaveBeenCalled();
    expect(internalOut).toContain("Holiday plans:");
    expect(internalOut).toContain("Jan Kowalski (2026-12-24): off — urlop");
  });

  it("refuses invalid dates and inverted ranges", async () => {
    expect(await listAbsencesTool.execute({ from: "not-a-date" }, ctx())).toContain("Invalid date");
    expect(await listAbsencesTool.execute({ from: "2026-12-30", to: "2026-12-20" }, ctx())).toContain("Invalid date range");
    expect(absencesMock.listAbsences).not.toHaveBeenCalled();
  });
});

describe("report-vacation", () => {
  it("writes directly to absences, frees desks, and posts escalation in internal DM", async () => {
    absencesMock.upsertAbsence.mockResolvedValueOnce({
      absence: recorded(),
      outcome: "created",
      freedDesks: ["A1"],
      refreshedPlans: ["2026-12-23"],
    });

    const out = await reportVacationTool.execute({ start_date: "2026-12-23", end_date: "2026-12-24", details: "urlop" }, ctx());
    expect(absencesMock.upsertAbsence).toHaveBeenCalledWith({
      userId: "u1",
      startDate: "2026-12-23",
      endDate: "2026-12-24",
      kind: "off",
      details: "urlop",
      access: ["internal"],
      source: "tool",
    });
    expect(classifierMock.postAbsenceEscalation).toHaveBeenCalledWith(expect.objectContaining({ absenceIds: ["abs-1"], channelId: "D1" }));
    expect(inngestMock.sendEvent).toHaveBeenCalledWith("manfrod/absence.asked", expect.objectContaining({ userId: "u1" }));
    expect(pendingMock.settleMessage).toHaveBeenCalledExactlyOnceWith("D1", "1700000000.000100");
    expect(out).toContain("Zwolniłem rezerwacje biurek: A1");
    expect(out).toContain("Zapytałem w wątku o udostępnienie klientom");
  });

  it("settles the message and asks about sharing again after a correction that is not shared", async () => {
    absencesMock.upsertAbsence.mockResolvedValueOnce({ absence: recorded(), outcome: "replaced", freedDesks: [], refreshedPlans: [] });
    const range = { start_date: "2026-12-23", end_date: "2026-12-24", correction: true };
    const out = await reportVacationTool.execute(range, ctx());
    expect(pendingMock.settleMessage).toHaveBeenCalledExactlyOnceWith("D1", "1700000000.000100");
    expect(classifierMock.postAbsenceEscalation).toHaveBeenCalledWith(expect.objectContaining({ writeAccess: ["internal"] }));
    expect(out).toContain("Zapytałem w wątku");
    expect(out).not.toContain("już udostępniona");

    vi.clearAllMocks();
    const shared = recorded({ access: ["internal", "external/all"] });
    absencesMock.upsertAbsence.mockResolvedValueOnce({ absence: shared, outcome: "replaced", freedDesks: [], refreshedPlans: [] });
    classifierMock.postAbsenceEscalation.mockResolvedValueOnce(false);
    expect(await reportVacationTool.execute(range, ctx())).toContain("już udostępniona klientom");
    expect(classifierMock.postAbsenceEscalation).toHaveBeenCalledWith(expect.objectContaining({ writeAccess: shared.access }));
    expect(inngestMock.sendEvent).not.toHaveBeenCalled();
  });

  it("leaves the message to the classifier when the write fails or there is no message", async () => {
    absencesMock.upsertAbsence.mockRejectedValueOnce(new Error("db down"));
    const range = { start_date: "2026-12-23", end_date: "2026-12-24" };
    expect(await reportVacationTool.execute(range, ctx())).toContain("Błąd zapisu");
    expect(await reportVacationTool.execute(range, ctx({ messageTs: null }))).toContain("Zapisałem");
    expect(pendingMock.settleMessage).not.toHaveBeenCalled();
  });

  it("hides unreadable details when reporting an overlap in a client channel", async () => {
    absencesMock.overlappingAbsences.mockResolvedValueOnce([
      { startDate: "2026-12-23", endDate: "2026-12-24", kind: "off", details: "tajny wyjazd", access: ["internal"] },
    ]);

    const out = await reportVacationTool.execute(
      { start_date: "2026-12-23", end_date: "2026-12-24" },
      ctx({ readableLevels: ["external/acme", "external/all"], writeAccess: ["internal", "external/acme"] }),
    );
    expect(out).toContain("Nothing saved yet");
    expect(out).not.toContain("tajny wyjazd");
    expect(absencesMock.upsertAbsence).not.toHaveBeenCalled();
    expect(pendingMock.settleMessage).not.toHaveBeenCalled();
  });

  it("refuses invalid dates", async () => {
    expect(await reportVacationTool.execute({ start_date: "2026-12-25", end_date: "2026-12-20" }, ctx())).toContain("Invalid dates");
    expect(absencesMock.upsertAbsence).not.toHaveBeenCalled();
  });

  it("records working_away without proposing client sharing or triggering leave nudges", async () => {
    absencesMock.upsertAbsence.mockResolvedValueOnce({
      absence: recorded({ kind: "working_away", details: "delegacja do Krakowa" }),
      outcome: "created",
      freedDesks: [],
      refreshedPlans: [],
    });

    const out = await reportVacationTool.execute(
      { start_date: "2026-12-17", end_date: "2026-12-18", working: true, details: "delegacja do Krakowa" },
      ctx(),
    );
    expect(out).toBe("Zapisałem pracę poza biurem: 2026-12-17..2026-12-18 (delegacja do Krakowa).");
    expect(classifierMock.postAbsenceEscalation).not.toHaveBeenCalled();
    expect(inngestMock.sendEvent).not.toHaveBeenCalled();
    expect(pendingMock.settleMessage).toHaveBeenCalledExactlyOnceWith("D1", "1700000000.000100");
  });

  it("records a group business trip for multiple teammates in one call", async () => {
    peopleMock.resolvePerson
      .mockResolvedValueOnce({ ok: true, user: { id: "u2", name: "Konrad Guzek", slackId: "U2", banned: false } })
      .mockResolvedValueOnce({ ok: true, user: { id: "u3", name: "Szymon Kowaliński", slackId: "U3", banned: false } });
    absencesMock.upsertAbsence
      .mockResolvedValueOnce({
        absence: recorded({ id: "a1", userId: "u1", kind: "working_away", details: "delegacja do Krakowa" }),
        outcome: "created",
        freedDesks: [],
        refreshedPlans: [],
      })
      .mockResolvedValueOnce({
        absence: recorded({ id: "a2", userId: "u2", kind: "working_away", details: "delegacja do Krakowa" }),
        outcome: "created",
        freedDesks: ["B2"],
        refreshedPlans: [],
      })
      .mockResolvedValueOnce({
        absence: recorded({ id: "a3", userId: "u3", kind: "working_away", details: "delegacja do Krakowa" }),
        outcome: "created",
        freedDesks: [],
        refreshedPlans: [],
      });

    const out = await reportVacationTool.execute(
      {
        start_date: "2026-12-17",
        end_date: "2026-12-18",
        working: true,
        details: "delegacja do Krakowa",
        people: ["ja", "Konrad Guzek", "Szymon Kowaliński"],
      },
      ctx(),
    );
    expect(absencesMock.upsertAbsence).toHaveBeenCalledTimes(3);
    expect(absencesMock.upsertAbsence).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ userId: "u1", kind: "working_away", access: ["internal"] }),
    );
    expect(absencesMock.upsertAbsence).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ userId: "u2", kind: "working_away", access: ["internal"] }),
    );
    expect(absencesMock.upsertAbsence).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ userId: "u3", kind: "working_away", access: ["internal"] }),
    );
    expect(classifierMock.postAbsenceEscalation).not.toHaveBeenCalled();
    expect(inngestMock.sendEvent).not.toHaveBeenCalled();
    expect(pendingMock.settleMessage).toHaveBeenCalledExactlyOnceWith("D1", "1700000000.000100");
    expect(out).toContain("Zapisałem pracę poza biurem (2026-12-17..2026-12-18 — delegacja do Krakowa) dla:");
    expect(out).toContain("- Kamil Marczak");
    expect(out).toContain("- Konrad Guzek (zwolnione biurka: B2)");
    expect(out).toContain("- Szymon Kowaliński");
  });

  it("refuses people outside internal channels and DMs without resolving team members", async () => {
    const out = await reportVacationTool.execute(
      { start_date: "2026-12-17", end_date: "2026-12-18", working: true, people: ["Konrad"] },
      ctx({ readableLevels: ["external/acme", "external/all"], writeAccess: ["internal", "external/acme"] }),
    );
    expect(out).toContain("tylko na kanałach zespołu");
    expect(accountsMock.listUsers).not.toHaveBeenCalled();
    expect(peopleMock.resolvePerson).not.toHaveBeenCalled();
    expect(absencesMock.upsertAbsence).not.toHaveBeenCalled();
  });

  it("saves a colleague's time off at internal access without asking the reporter about clients", async () => {
    peopleMock.resolvePerson.mockResolvedValueOnce({
      ok: true,
      user: { id: "u3", name: "Szymon Kowaliński", slackId: "U3", banned: false },
    });
    absencesMock.upsertAbsence.mockResolvedValueOnce({
      absence: recorded({ id: "a3", userId: "u3", kind: "off", details: "L4" }),
      outcome: "created",
      freedDesks: [],
      refreshedPlans: [],
    });

    const out = await reportVacationTool.execute(
      { start_date: "2026-12-18", end_date: "2026-12-18", details: "L4", people: ["Szymon Kowaliński"] },
      ctx(),
    );
    expect(absencesMock.upsertAbsence).toHaveBeenCalledWith(expect.objectContaining({ userId: "u3", access: ["internal"], kind: "off" }));
    expect(classifierMock.postAbsenceEscalation).not.toHaveBeenCalled();
    expect(inngestMock.sendEvent).toHaveBeenCalledExactlyOnceWith(
      "manfrod/absence.recorded",
      expect.objectContaining({ userId: "u3", working: false }),
    );
    expect(out).toContain("- Szymon Kowaliński");
  });

  it("prevents non-admins from overwriting a colleague's existing absence, but allows admins with correction: true", async () => {
    const existing = [{ startDate: "2026-12-17", endDate: "2026-12-18", kind: "off", details: "urlop", access: ["internal"] }];
    peopleMock.resolvePerson.mockResolvedValue({
      ok: true,
      user: { id: "u2", name: "Konrad Guzek", slackId: "U2", banned: false },
    });
    absencesMock.overlappingAbsences.mockResolvedValueOnce(existing);

    const refused = await reportVacationTool.execute(
      { start_date: "2026-12-17", end_date: "2026-12-18", working: true, people: ["Konrad Guzek"], correction: true },
      ctx(),
    );
    expect(refused).toContain("tylko ta osoba lub admin");
    expect(absencesMock.upsertAbsence).not.toHaveBeenCalled();

    accountsMock.listUsers.mockResolvedValueOnce([
      { id: "u1", name: "Kamil Marczak", slackId: "U1", role: "admin", banned: false },
      { id: "u2", name: "Konrad Guzek", slackId: "U2", role: "member", banned: false },
    ]);
    absencesMock.overlappingAbsences.mockResolvedValueOnce(existing);
    absencesMock.upsertAbsence.mockResolvedValueOnce({
      absence: recorded({ id: "a2", userId: "u2", kind: "working_away", details: "Kraków" }),
      outcome: "replaced",
      freedDesks: [],
      refreshedPlans: [],
    });

    const allowed = await reportVacationTool.execute(
      { start_date: "2026-12-17", end_date: "2026-12-18", working: true, details: "Kraków", people: ["Konrad Guzek"], correction: true },
      ctx(),
    );
    expect(absencesMock.upsertAbsence).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ userId: "u2", kind: "working_away", details: "Kraków" }),
    );
    expect(allowed).toContain("- Konrad Guzek");
  });

  it("saves nothing when any person in people cannot be resolved or is banned", async () => {
    peopleMock.resolvePerson
      .mockResolvedValueOnce({ ok: true, user: { id: "u2", name: "Konrad Guzek", slackId: "U2", banned: false } })
      .mockResolvedValueOnce({ ok: false, unknown: true, message: 'nie znam nikogo takiego jak "Nieznany"' });

    const out = await reportVacationTool.execute(
      { start_date: "2026-12-17", end_date: "2026-12-18", working: true, people: ["Konrad Guzek", "Nieznany"] },
      ctx(),
    );
    expect(out).toContain("Nothing saved");
    expect(out).toContain("list-team-members");
    expect(absencesMock.upsertAbsence).not.toHaveBeenCalled();
  });
});

describe("followUpAbsence", () => {
  it("skips escalation and events for working_away records", async () => {
    const rows = [recorded({ kind: "working_away", startDate: "2026-12-17", endDate: "2026-12-18", details: "delegacja do Krakowa" })];
    const msgCtx = { channel: "D1", ts: "1.0", threadTs: null, slackUserId: "U1" };
    expect(await followUpAbsence({ msgCtx }, rows as never)).toBe(false);
    expect(classifierMock.postAbsenceEscalation).not.toHaveBeenCalled();
    expect(inngestMock.sendEvent).not.toHaveBeenCalled();
  });
  it("asks once about separate ranges and names the exact days", async () => {
    const rows = [
      recorded({ startDate: "2026-12-04", endDate: "2026-12-04" }),
      recorded({ id: "abs-2", startDate: "2026-12-11", endDate: "2026-12-11" }),
    ];
    const msgCtx = { channel: "D1", ts: "1.0", threadTs: null, slackUserId: "U1" };
    expect(await followUpAbsence({ msgCtx }, rows as never)).toBe(true);
    expect(classifierMock.postAbsenceEscalation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ absenceIds: ["abs-1", "abs-2"], content: expect.stringContaining("tylko 2026-12-04, 2026-12-11") }),
    );
    expect(inngestMock.sendEvent).toHaveBeenCalledExactlyOnceWith(
      "manfrod/absence.asked",
      expect.objectContaining({
        startDate: "2026-12-04",
        endDate: "2026-12-11",
        ranges: [
          { startDate: "2026-12-04", endDate: "2026-12-04" },
          { startDate: "2026-12-11", endDate: "2026-12-11" },
        ],
      }),
    );
  });
});

describe("cancel-vacation", () => {
  it("deletes from absences and reports refreshed desk plans", async () => {
    absencesMock.deleteAbsences.mockResolvedValueOnce({
      deleted: [recorded()],
      refreshedPlans: ["2026-12-23"],
    });

    const out = await cancelVacationTool.execute({ start_date: "2026-12-23", end_date: "2026-12-24" }, ctx());
    expect(absencesMock.deleteAbsences).toHaveBeenCalledWith("u1", "2026-12-23", "2026-12-24");
    expect(pendingMock.settleMessage).toHaveBeenCalledExactlyOnceWith("D1", "1700000000.000100");
    expect(out).toContain("Usunięto nieobecność: 2026-12-23..2026-12-24 (urlop/wolne — urlop)");
    expect(out).toContain("Updated the posted desk plan for 2026-12-23");
  });

  it("hides details the channel may not read", async () => {
    absencesMock.deleteAbsences.mockResolvedValueOnce({ deleted: [recorded({ details: "tajny wyjazd" })], refreshedPlans: [] });
    const out = await cancelVacationTool.execute({ start_date: "2026-12-23" }, ctx({ readableLevels: ["external/acme", "external/all"] }));
    expect(out).toContain("Usunięto nieobecność: 2026-12-23..2026-12-24 (urlop/wolne)");
    expect(out).not.toContain("tajny wyjazd");
  });

  it("does not settle the message when nothing was deleted", async () => {
    expect(await cancelVacationTool.execute({ start_date: "2026-12-23" }, ctx())).toContain("nic nie usunięto");
    expect(pendingMock.settleMessage).not.toHaveBeenCalled();
  });

  it("refuses invalid dates", async () => {
    expect(await cancelVacationTool.execute({ start_date: "bad" }, ctx())).toContain("Invalid dates");
    expect(absencesMock.deleteAbsences).not.toHaveBeenCalled();
  });
});
