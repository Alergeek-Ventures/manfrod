import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  selectLimit: vi.fn(async () => [] as unknown[]),
  updateWhere: vi.fn(async () => []),
  updateSet: vi.fn(),
}));

mocks.updateSet.mockReturnValue({ where: mocks.updateWhere });

vi.mock("../../lib/db/index.ts", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: mocks.selectLimit,
        }),
      }),
    }),
    update: () => ({
      set: mocks.updateSet,
    }),
  },
  tables: { kalafiorniaConnections: { userId: "user_id", id: "id" } },
}));

vi.mock("../../lib/config.ts", () => ({
  config: { kalafiorniaOfficeAccessApiKey: "test-key" },
}));

const { listOfficeAccessLog, openDoor } = await import("../../lib/kalafiornia.ts");

const originalFetch = globalThis.fetch;

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("listOfficeAccessLog", () => {
  const entries = [
    { time: "2026-12-16T07:24:00Z", event: "open", doorId: "1", userName: "Jakub Waligóra", openedBy: "key" },
    { time: "2026-12-16T08:05:00Z", event: "open", doorId: "1", userName: "Mirosław Jakieła", openedBy: "app" },
    { time: "2026-12-16T08:15:00Z", event: "open", doorId: "1", userName: "Szymon Kowaliński", openedBy: "key" },
  ];

  it("matches names regardless of Polish diacritics including ł", async () => {
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify(entries), { status: 200, headers: { "content-type": "application/json" } }),
    ) as typeof fetch;

    const waligora = await listOfficeAccessLog({ since: "2026-12-16", userName: "Waligora" });
    expect(waligora.ok).toBe(true);
    if (waligora.ok) expect(waligora.value.map((e) => e.user_name)).toEqual(["Jakub Waligóra"]);

    const jakiela = await listOfficeAccessLog({ since: "2026-12-16", userName: "Miroslaw Jakiela" });
    expect(jakiela.ok).toBe(true);
    if (jakiela.ok) expect(jakiela.value.map((e) => e.user_name)).toEqual(["Mirosław Jakieła"]);

    const kowalinski = await listOfficeAccessLog({ since: "2026-12-16", userName: "Kowalinski" });
    expect(kowalinski.ok).toBe(true);
    if (kowalinski.ok) expect(kowalinski.value.map((e) => e.user_name)).toEqual(["Szymon Kowaliński"]);
  });
});

describe("openDoor", () => {
  it("marks the connection invalid on HTTP 401", async () => {
    mocks.selectLimit.mockResolvedValueOnce([{ id: "conn-1", userId: "u-1", session: "expired-sess", status: "connected" }]);
    globalThis.fetch = vi.fn(async () => new Response("Not logged in.", { status: 401 })) as typeof fetch;

    const result = await openDoor("u-1", "door-1");
    expect(result).toEqual({ ok: false, error: "session_invalid" });
    expect(mocks.updateSet).toHaveBeenCalledWith({ status: "invalid" });
  });
});
