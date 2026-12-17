import { beforeEach, describe, expect, it, vi } from "vitest";
import { NUDGE_KINDS } from "../../lib/nudges/store.ts";

const mocks = vi.hoisted(() => ({
  listConnectionsForProvider: vi.fn(async () => [{ userId: "u1" }, { userId: "u2" }]),
  ensureValidToken: vi.fn(async () => ({ ok: false as const, error: "expired" })),
  getUser: vi.fn(async (id: string) => ({ id, name: id })),
  isEnabled: vi.fn(async (_userId: string, _kind: string) => true),
  isAbsent: vi.fn(async (_userId: string, _date: string) => false),
}));

vi.mock("../../lib/mcp/index.ts", () => ({
  builtinProviders: () => [{ id: "firmowid" }],
  listConnectionsForProvider: mocks.listConnectionsForProvider,
  ensureValidToken: mocks.ensureValidToken,
}));
vi.mock("../../lib/accounts.ts", () => ({ getUser: mocks.getUser }));
vi.mock("../../lib/nudges/store.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/nudges/store.ts")>()),
  isEnabled: mocks.isEnabled,
}));
vi.mock("../../lib/nudges/signals.ts", () => ({ isAbsent: mocks.isAbsent }));

const { nextOccurrences, scheduleFirmowidEvening, scheduleFirmowidMorning } = await import("../../lib/schedulers.ts");

beforeEach(() => vi.clearAllMocks());

describe("nextOccurrences", () => {
  it("returns runs inside the 12h window in the given timezone", () => {
    const runs = nextOccurrences("0 9 * * *", "Europe/Warsaw", new Date("2026-10-23T05:00:00Z"));
    expect(runs.map((run) => run.toISOString())).toEqual(["2026-10-23T07:00:00.000Z"]);
  });

  it("returns every run for frequent schedules", () => {
    expect(nextOccurrences("0 * * * *", "UTC", new Date("2026-10-23T00:30:00Z"))).toHaveLength(12);
  });

  it("returns nothing for an invalid expression", () => {
    expect(nextOccurrences("not a cron", "UTC", new Date())).toEqual([]);
  });
});

describe("Firmowid check-in scheduling preferences", () => {
  it("exposes firmowid_checkins in NUDGE_KINDS and skips disabled or away users", async () => {
    expect(NUDGE_KINDS.firmowid_checkins).toBeTruthy();

    mocks.isEnabled.mockImplementation(async (userId) => userId !== "u1");
    mocks.isAbsent.mockImplementation(async (userId) => userId === "u2");

    const evening = await scheduleFirmowidEvening();
    expect(evening.scheduled).toEqual([]);
    expect(evening.skipped).toEqual([
      { user: "u1", reason: "turned off" },
      { user: "u2", reason: expect.stringMatching(/^away on /) },
    ]);
    expect(mocks.ensureValidToken).not.toHaveBeenCalled();

    const morning = await scheduleFirmowidMorning();
    expect(morning.scheduled).toEqual([]);
    expect(morning.skipped).toHaveLength(2);
  });
});
