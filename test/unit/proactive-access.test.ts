import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getUser: vi.fn(async (id: string) => ({ id, slackId: "U1", slackDmChannelId: "D1" })),
  readOnlyAccess: vi.fn(async (userId: string, _channelId: string) => ({
    readableLevels: [`private/${userId}`, "internal", "external/all"],
    writeAccess: [`private/${userId}`],
  })),
  sendToSlack: vi.fn(async () => ({})),
  selectLimit: vi.fn(async () => []),
}));

vi.mock("../../lib/accounts.ts", () => ({ getUser: mocks.getUser }));
vi.mock("../../lib/memory/access.ts", () => ({ readOnlyAccess: mocks.readOnlyAccess }));
vi.mock("../../lib/inngest/runtime.ts", () => ({ agentRuntime: () => ({ sendToSlack: mocks.sendToSlack }) }));
vi.mock("../../lib/db/index.ts", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: mocks.selectLimit,
          }),
        }),
      }),
    }),
  },
  tables: { proactiveThreads: {} },
}));

const { deliverProactive, continueProactive } = await import("../../lib/proactive.ts");

beforeEach(() => vi.clearAllMocks());

describe("proactive runs carry user memory access", () => {
  it("resolves readableLevels and writeAccess on deliverProactive", async () => {
    await deliverProactive("u-franek", "check limits", { kind: "trigger", key: "recurring:1" });
    expect(mocks.readOnlyAccess).toHaveBeenCalledWith("u-franek", "D1");
    const [, , auth] = mocks.sendToSlack.mock.calls[0] as unknown as [unknown, unknown, { attributes: Record<string, unknown> }];
    expect(auth.attributes.readableLevels).toEqual(["private/u-franek", "internal", "external/all"]);
    expect(auth.attributes.writeAccess).toEqual(["private/u-franek"]);
  });

  it("replaces empty access arrays passed in attributes", async () => {
    await deliverProactive("u-franek", "check task", {
      kind: "task",
      attributes: { readableLevels: [], writeAccess: [] },
    });
    expect(mocks.readOnlyAccess).toHaveBeenCalledWith("u-franek", "D1");
    const [, , auth] = mocks.sendToSlack.mock.calls[0] as unknown as [unknown, unknown, { attributes: Record<string, unknown> }];
    expect(auth.attributes.readableLevels).toEqual(["private/u-franek", "internal", "external/all"]);
    expect(auth.attributes.writeAccess).toEqual(["private/u-franek"]);
  });

  it("preserves explicit non-empty access arrays", async () => {
    await deliverProactive("u-franek", "check task", {
      kind: "task",
      attributes: { readableLevels: ["internal"], writeAccess: ["internal"] },
    });
    expect(mocks.readOnlyAccess).not.toHaveBeenCalled();
    const [, , auth] = mocks.sendToSlack.mock.calls[0] as unknown as [unknown, unknown, { attributes: Record<string, unknown> }];
    expect(auth.attributes.readableLevels).toEqual(["internal"]);
    expect(auth.attributes.writeAccess).toEqual(["internal"]);
  });

  it("resolves access on continueProactive in the DM thread", async () => {
    await continueProactive("u-franek", "follow up", { channelId: "D1", threadTs: "100.1" }, { kind: "trigger" });
    expect(mocks.readOnlyAccess).toHaveBeenCalledWith("u-franek", "D1");
    const [, , auth] = mocks.sendToSlack.mock.calls[0] as unknown as [unknown, unknown, { attributes: Record<string, unknown> }];
    expect(auth.attributes.readableLevels).toEqual(["private/u-franek", "internal", "external/all"]);
    expect(auth.attributes.writeAccess).toEqual(["private/u-franek"]);
  });
});
