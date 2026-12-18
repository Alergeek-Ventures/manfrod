import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BufferedMessage } from "../../lib/db/schema.ts";

const state = vi.hoisted(() => ({ audience: "internal", access: ["internal"], detected: "company_channel" as string | null }));
const post = vi.hoisted(() => vi.fn(async () => ({ ok: true, body: { ts: "2.0" } })));
const sendEvent = vi.hoisted(() => vi.fn(async () => true));
const putConfirmation = vi.hoisted(() => vi.fn());
const upsertAbsence = vi.hoisted(() => vi.fn());

vi.mock("../../lib/absences.ts", () => ({
  addAbsencesAccess: vi.fn(),
  overlappingAbsences: async () => [{ id: "a1" }],
  upcomingAbsences: async () => [],
  upsertAbsence,
}));
vi.mock("../../lib/accounts.ts", () => ({ getUserBySlackId: async () => ({ id: "u1" }) }));
vi.mock("../../lib/agent-settings.ts", () => ({ channelLanguage: async () => ({ code: "pl" }) }));
vi.mock("../../lib/inngest/client.ts", () => ({
  EVENTS: { absenceAsked: "asked", absenceRecorded: "recorded" },
  sendEvent,
}));
vi.mock("../../lib/llm/index.ts", async (original) => ({
  ...(await original<object>()),
  generateText: async () => ({
    text: JSON.stringify([
      { action: "create_absence", note: "urlop", start_date: "2031-12-22", end_date: "2031-12-24", replaces: true, people: null },
    ]),
  }),
}));
vi.mock("../../lib/memory/access.ts", async (original) => ({
  ...(await original<object>()),
  channelAudience: async () => state.audience,
  getActiveMapping: async () => null,
}));
vi.mock("../../lib/memory/action-decider.ts", () => ({ decideAction: async () => null }));
vi.mock("../../lib/memory/channel-detector.ts", () => ({
  detect: () => (state.detected ? { kind: state.detected, clientId: null } : null),
  ensureMapping: async () => state.access,
}));
vi.mock("../../lib/memory/pending.ts", () => ({
  peek: async () => ({ flag: null, ops: [] }),
  take: async () => ({ flag: null, ops: [] }),
  putConfirmation,
}));
vi.mock("../../lib/slack/api.ts", () => ({ post, addReaction: vi.fn() }));

const { classifyBatch, postAbsenceEscalation } = await import("../../lib/memory/classifier.ts");

const classify = () => classifyBatch([{ user: "U1", text: "jednak 22-24", ts: "1.0" } as BufferedMessage], "C1", "channel");
const saved = (access: string[]) => upsertAbsence.mockResolvedValueOnce({ absence: { id: "a1", access }, outcome: "replaced" });

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(state, { audience: "internal", access: ["internal"], detected: "company_channel" });
});

describe("a correction the classifier picks up (replaces: true)", () => {
  it("asks about sharing again when the absence is internal only", async () => {
    saved(["internal"]);
    await classify();
    expect(upsertAbsence).toHaveBeenCalledWith(expect.objectContaining({ startDate: "2031-12-22", endDate: "2031-12-24" }));
    expect(post).toHaveBeenCalledExactlyOnceWith("chat.postMessage", expect.objectContaining({ channel: "C1", thread_ts: "1.0" }));
    expect(putConfirmation).toHaveBeenCalledWith("2.0", "C1", expect.objectContaining({ absence_ids: ["a1"], write_access: ["internal"] }));
    expect(sendEvent).toHaveBeenCalledExactlyOnceWith("asked", expect.objectContaining({ userId: "u1" }));
  });

  it("does not ask when the absence is already shared with clients", async () => {
    saved(["internal", "external/all"]);
    await classify();
    expect(upsertAbsence).toHaveBeenCalledOnce();
    expect(post).not.toHaveBeenCalled();
    expect(sendEvent).not.toHaveBeenCalled();
  });

  it.each([null, "company_channel"])("never asks in a client channel (detected as %s)", async (detected) => {
    Object.assign(state, { audience: "external", access: ["external/acme", "external/all"], detected });
    saved(["internal"]);
    await classify();
    expect(upsertAbsence).toHaveBeenCalledOnce();
    expect(post).not.toHaveBeenCalled();
    expect(sendEvent).not.toHaveBeenCalled();
  });
});

describe("postAbsenceEscalation", () => {
  const ask = () =>
    postAbsenceEscalation({
      channelId: "C1",
      threadTs: "1.0",
      absenceIds: ["a1"],
      content: "tajny wyjazd",
      writeAccess: ["internal"],
      absence: { userId: "u1", startDate: "2031-12-22", endDate: "2031-12-24", working: false, details: "tajny wyjazd" },
    });

  it("posts an internal-only absence in a team channel but never in a client channel", async () => {
    expect(await ask()).toBe(true);
    post.mockClear();
    state.audience = "external";
    expect(await ask()).toBe(false);
    expect(post).not.toHaveBeenCalled();
    expect(putConfirmation).toHaveBeenCalledOnce();
  });

  it("never asks to share working_away with clients", async () => {
    const asked = await postAbsenceEscalation({
      channelId: "C1",
      threadTs: "1.0",
      absenceIds: ["a1"],
      content: "delegacja do Krakowa",
      writeAccess: ["internal"],
      absence: { userId: "u1", startDate: "2031-12-22", endDate: "2031-12-24", working: true, details: "delegacja do Krakowa" },
    });
    expect(asked).toBe(false);
    expect(post).not.toHaveBeenCalled();
    expect(putConfirmation).not.toHaveBeenCalled();
  });
});
