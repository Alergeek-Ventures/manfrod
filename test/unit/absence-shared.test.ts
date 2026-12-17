import { beforeEach, describe, expect, it, vi } from "vitest";

const pending = vi.hoisted(() => ({ current: null as Record<string, unknown> | null }));
const sendEvent = vi.hoisted(() => vi.fn(async () => true));

const addAbsenceAccess = vi.hoisted(() => vi.fn(async (): Promise<{ id: string } | null> => ({ id: "a1" })));
const overlappingAbsences = vi.hoisted(() => vi.fn(async () => [] as { id: string; startDate: string; endDate: string }[]));
const post = vi.hoisted(() => vi.fn(async () => ({ ok: true, body: {} })));
const escalateNoteAccess = vi.hoisted(() => vi.fn(async () => ({ ok: true })));

vi.mock("../../lib/memory/pending.ts", () => ({
  getConfirmation: vi.fn(async () => (pending.current ? { channelId: "D1", payload: pending.current } : null)),
  deleteConfirmation: vi.fn(),
  putConfirmation: vi.fn(),
  peek: vi.fn(),
  take: vi.fn(),
}));
vi.mock("../../lib/slack/api.ts", () => ({ post }));
vi.mock("../../lib/inngest/client.ts", () => ({ EVENTS: { absenceShared: "manfrod/absence.shared" }, sendEvent }));
vi.mock("../../lib/memory/nodes.ts", () => ({ escalateNoteAccess }));
vi.mock("../../lib/absences.ts", () => ({ addAbsenceAccess, overlappingAbsences }));

const { resolveEscalation } = await import("../../lib/memory/classifier.ts");

const absence = { userId: "u1", startDate: "2026-11-02", endDate: "2026-11-06", working: false, details: "urlop" };
const payload = (extra: Record<string, unknown>) => ({
  node_id: null,
  absence_id: "a1",
  options: ["internal", "external/all"],
  preselected: ["internal", "external/all"],
  write_access: ["internal"],
  lang: "pl",
  author_slack_id: "U1",
  ...extra,
});
const clicker = { slackUserId: "U1", threadTs: undefined };

describe("resolveEscalation", () => {
  beforeEach(() => {
    sendEvent.mockClear();
    addAbsenceAccess.mockClear();
    post.mockClear();
  });

  it("starts the absence follow-up and widens absence access once the author picks who sees it", async () => {
    pending.current = payload({ absence });
    await resolveEscalation("save", ["external/all"], "D1", "1.0", clicker);
    expect(addAbsenceAccess).toHaveBeenCalledWith("a1", "external/all");
    expect(sendEvent).toHaveBeenCalledWith("manfrod/absence.shared", absence);
  });

  it("finds the absence behind a prompt posted before absences had their own table", async () => {
    pending.current = payload({ absence, absence_id: undefined, node_id: "n1" });
    overlappingAbsences.mockResolvedValueOnce([
      { id: "longer", startDate: "2026-11-01", endDate: "2026-11-06" },
      { id: "a7", startDate: "2026-11-02", endDate: "2026-11-06" },
    ]);
    await resolveEscalation("save", ["external/all"], "D1", "1.0", clicker);
    expect(addAbsenceAccess).toHaveBeenCalledWith("a7", "external/all");
    expect(post).toHaveBeenCalledWith("chat.update", expect.objectContaining({ text: expect.stringContaining("✅") }));
  });

  it("reports failure when the absence behind the prompt is gone", async () => {
    pending.current = payload({ absence, absence_id: undefined, node_id: "n1" });
    await resolveEscalation("save", ["external/all"], "D1", "1.0", clicker);
    pending.current = payload({ absence });
    addAbsenceAccess.mockResolvedValueOnce(null);
    await resolveEscalation("save", ["external/all"], "D1", "1.0", clicker);
    expect(escalateNoteAccess).not.toHaveBeenCalled();
    expect(post).toHaveBeenCalledTimes(2);
    for (const nth of [1, 2])
      expect(post).toHaveBeenNthCalledWith(nth, "chat.update", expect.objectContaining({ text: expect.stringContaining("Nie udało się") }));
  });

  it("starts it when the author keeps the absence private too", async () => {
    pending.current = payload({ absence });
    await resolveEscalation("cancel", [], "D1", "1.0", clicker);
    expect(sendEvent).toHaveBeenCalledWith("manfrod/absence.shared", absence);
  });

  it("does not start it for an ordinary note or someone else's click", async () => {
    pending.current = payload({});
    await resolveEscalation("save", ["internal"], "D1", "1.0", clicker);
    pending.current = payload({ absence });
    await resolveEscalation("save", ["internal"], "D1", "1.0", { slackUserId: "U2", threadTs: undefined });
    expect(sendEvent).not.toHaveBeenCalled();
  });
});
