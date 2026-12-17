import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SentDm } from "../../lib/db/schema.ts";

const mocks = vi.hoisted(() => ({
  channelHistory: vi.fn(async (): Promise<Record<string, unknown>[] | null> => []),
  listFullThread: vi.fn(async (): Promise<Record<string, unknown>[] | null> => []),
  selectLimit: vi.fn(async (): Promise<unknown[]> => []),
}));

vi.mock("../../lib/slack/api.ts", () => ({
  channelHistory: mocks.channelHistory,
  listFullThread: mocks.listFullThread,
  deactivatedSlackIds: vi.fn(async () => new Set<string>()),
  post: vi.fn(async () => ({ ok: true, body: { ts: "1.1" } })),
}));

vi.mock("../../lib/db/index.ts", () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            orderBy: () => ({
              limit: mocks.selectLimit,
            }),
          }),
        }),
        leftJoin: () => ({
          where: () => ({
            orderBy: () => ({
              limit: mocks.selectLimit,
            }),
          }),
        }),
      }),
    }),
  },
  tables: {
    sentDms: {
      recipientUserId: "recipient_user_id",
      senderUserId: "sender_user_id",
      originChannelId: "origin_channel_id",
      originThreadTs: "origin_thread_ts",
      channelId: "channel_id",
      taskId: "task_id",
      insertedAt: "inserted_at",
    },
    users: { id: "id", name: "name", slackId: "slack_id" },
  },
}));

const { repliesSince, threadDmsPrompt, receivedDmsPrompt } = await import("../../lib/tasks/dms.ts");

const dm = (overrides: Partial<SentDm> = {}): SentDm =>
  ({
    id: "dm-1",
    taskId: null,
    senderUserId: "u-franek",
    recipientUserId: "u-jakub",
    channelId: "D_JAKUB",
    messageTs: "100.0",
    text: "ile % limitu Claude zużyłeś?",
    originChannelId: "D_FRANEK",
    originThreadTs: "50.0",
    insertedAt: new Date("2026-12-16T08:00:00Z"),
    ...overrides,
  }) as SentDm;

beforeEach(() => vi.clearAllMocks());

describe("repliesSince", () => {
  it("returns plain text replies in chronological order", async () => {
    mocks.channelHistory.mockResolvedValueOnce([
      { ts: "102.0", user: "U_JAKUB", text: "na firmowida" },
      { ts: "101.0", user: "U_JAKUB", text: "100%" },
      { ts: "99.0", user: "U_JAKUB", text: "old message" },
    ]);
    expect(await repliesSince(dm(), "U_JAKUB")).toEqual(["100%", "na firmowida"]);
  });

  it("includes attachment names and Manfrod's DM reply for screenshot-only answers", async () => {
    mocks.channelHistory.mockResolvedValueOnce([{ ts: "101.0", user: "U_JAKUB", text: "", files: [{ name: "image.png" }] }]);
    mocks.listFullThread.mockResolvedValueOnce([]).mockResolvedValueOnce([
      { ts: "101.0", user: "U_JAKUB", text: "", files: [{ name: "image.png" }] },
      { ts: "101.5", user: "U_BOT", text: "zapisuję: 77,5% limitu tygodniowego" },
    ]);

    const replies = await repliesSince(dm(), "U_JAKUB");
    expect(replies).toEqual(['[attachments: image.png] (your reply in that DM: "zapisuję: 77,5% limitu tygodniowego")']);
  });
});

describe("threadDmsPrompt", () => {
  it("reverses newest-first query results back to chronological order", async () => {
    mocks.selectLimit.mockResolvedValueOnce([
      {
        dm: dm({ messageTs: "200.0", text: "second", insertedAt: new Date("2026-12-16T10:00:00Z") }),
        name: "Kamil",
        slackId: "U_KAMIL",
      },
      {
        dm: dm({ messageTs: "100.0", text: "first", insertedAt: new Date("2026-12-15T10:00:00Z") }),
        name: "Agata",
        slackId: "U_AGATA",
      },
    ]);
    const prompt = await threadDmsPrompt("D_FRANEK:50.0");
    expect(prompt.indexOf("Agata")).toBeLessThan(prompt.indexOf("Kamil"));
  });
});

describe("receivedDmsPrompt", () => {
  it("surfaces recent non-task DMs sent to the person and skips non-DM channels", async () => {
    expect(await receivedDmsPrompt("C_GENERAL")).toBe("");
    mocks.selectLimit.mockResolvedValueOnce([
      {
        dm: dm({
          channelId: "D_MATEUSZ",
          text: "hej, pytam o limit Codexa",
          originChannelId: "D_FRANEK",
          originThreadTs: "50.0",
        }),
        senderName: "Franek Madej",
      },
    ]);
    const prompt = await receivedDmsPrompt("D_MATEUSZ", "999.0");
    expect(prompt).toContain("[Direct messages you recently sent to this person]");
    expect(prompt).toContain("on behalf of Franek Madej");
    expect(prompt).toContain("hej, pytam o limit Codexa");
  });

  it("omits a DM that originated in the exact same thread", async () => {
    mocks.selectLimit.mockResolvedValueOnce([
      {
        dm: dm({ channelId: "D_FRANEK", originChannelId: "D_FRANEK", originThreadTs: "50.0" }),
        senderName: "Franek Madej",
      },
    ]);
    expect(await receivedDmsPrompt("D_FRANEK", "50.0")).toBe("");
  });
});
