import { beforeEach, describe, expect, it, vi } from "vitest";

const slack = vi.hoisted(() => ({
  botIdentity: vi.fn(async () => ({ botId: "B1", userId: "UBOT", teamId: "T1", url: "" }) as unknown),
  channelHistory: vi.fn(async (..._args: unknown[]) => [] as Record<string, unknown>[] | null),
  listFullThread: vi.fn(async (..._args: unknown[]) => null as Record<string, unknown>[] | null),
}));
const generateText = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ text: '{"send": false, "reason": "already said"}' })));
const deliverProactive = vi.hoisted(() => vi.fn());
const recordDelivery = vi.hoisted(() => vi.fn());

vi.mock("../../lib/slack/api.ts", () => slack);
vi.mock("../../lib/llm/index.ts", () => ({
  AGENT_MODEL: "m",
  FALLBACK_CHAIN: [],
  generateText,
  system: (content: string) => ({ role: "system", content }),
  user: (content: string) => ({ role: "user", content }),
}));
vi.mock("../../lib/agent-settings.ts", () => ({ internalLanguage: async () => "Polish" }));
vi.mock("../../lib/proactive.ts", () => ({ deliverProactive }));
vi.mock("../../lib/nudges/store.ts", () => ({ NUDGE_KINDS: { waiting: "waiting" }, recordDelivery }));

const { recentDmMessages, recentOwnPosts } = await import("../../lib/nudges/history.ts");
const { decide, run } = await import("../../lib/nudges/compose.ts");

const ts = (iso: string) => String(Date.parse(iso) / 1000);
const promptText = () => (generateText.mock.calls[0][0] as { content: string }[])[1].content;

beforeEach(() => vi.clearAllMocks());

describe("recentDmMessages", () => {
  it("shows both sides of the DM with thread replies, oldest first", async () => {
    const root = { bot_id: "B1", ts: ts("2026-12-28T08:00:00Z"), text: "Wątki", reply_count: 2 };
    slack.channelHistory.mockResolvedValueOnce([{ user: "U1", ts: ts("2026-12-28T10:00:00Z"), text: "dzięki" }, root]);
    slack.listFullThread.mockResolvedValueOnce([
      root,
      { bot_id: "B1", ts: ts("2026-12-28T08:01:00Z"), text: "Ola czeka\nna review" },
      { user: "U1", ts: ts("2026-12-28T08:05:00Z"), text: "już zrobione" },
    ]);
    expect(await recentDmMessages("D1")).toBe(
      [
        "- [2026-12-28 09:00] you (Manfrod): Wątki",
        "    [2026-12-28 09:01] you (Manfrod): Ola czeka na review",
        "    [2026-12-28 09:05] them: już zrobione",
        "- [2026-12-28 11:00] them: dzięki",
      ].join("\n"),
    );
  });

  it("keeps the start and the end of a long thread", async () => {
    const thread = Array.from({ length: 10 }, (_, index) => ({ user: "U1", ts: String(1_800_000_000 + index), text: `m${index}` }));
    slack.channelHistory.mockResolvedValueOnce([{ ...thread[0], reply_count: 9 }]);
    slack.listFullThread.mockResolvedValueOnce(thread);
    const shown = [...(await recentDmMessages("D1")).matchAll(/m\d/g)].map(([text]) => text);
    expect(shown).toEqual(["m0", "m1", "m6", "m7", "m8", "m9"]);
  });

  it("is empty when Slack can't be read", async () => {
    slack.channelHistory.mockResolvedValueOnce(null);
    expect(await recentDmMessages("D1")).toBe("");
    slack.channelHistory.mockRejectedValueOnce(new Error("down"));
    expect(await recentDmMessages("D1")).toBe("");
    expect(await recentDmMessages(null)).toBe("");
  });
});

describe("recentOwnPosts", () => {
  it("lists only Manfrod's posts, not people's or other bots'", async () => {
    slack.channelHistory.mockResolvedValueOnce([
      { user: "U1", ts: ts("2026-12-28T12:00:00Z"), text: "release poszedł" },
      { bot_id: "B2", ts: ts("2026-12-28T11:00:00Z"), text: "CI green" },
      { bot_id: "B1", ts: ts("2026-12-28T10:00:00Z"), text: "podsumowanie" },
    ]);
    expect(await recentOwnPosts("C1")).toBe("- [2026-12-28 11:00] you (Manfrod): podsumowanie");
  });
});

describe("deciding with recent messages", () => {
  const brief = { kind: "k", audience: "a", guidance: "g", context: "c" };

  it("adds the messages to the prompt only when there are any", async () => {
    await decide({ ...brief, recentMessages: "- hej" });
    expect(promptText()).toContain("<recent_messages>\n- hej\n</recent_messages>");
    generateText.mockClear();
    await decide({ ...brief, recentMessages: "" });
    expect(promptText()).not.toContain("recent_messages");
  });

  it("gives every DM nudge the person's DM and stays silent when the model declines", async () => {
    slack.channelHistory.mockResolvedValueOnce([{ bot_id: "B1", ts: ts("2026-12-28T08:00:00Z"), text: "Ola czeka" }]);
    const person = { id: "u1", name: "Ala", slackId: "U1", slackDmChannelId: "D1" } as never;
    expect(await run({ kind: "waiting", period: "2026-12-29", person, guidance: "g", context: "c", followUp: "f" })).toBe(false);
    expect(slack.channelHistory).toHaveBeenCalledWith("D1", expect.any(String));
    expect(promptText()).toContain("you (Manfrod): Ola czeka");
    expect(deliverProactive).not.toHaveBeenCalled();
    expect(recordDelivery).toHaveBeenCalledWith("u1", "waiting", "2026-12-29", false, "already said");
  });
});
