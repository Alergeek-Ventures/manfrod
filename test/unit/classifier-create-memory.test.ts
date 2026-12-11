import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  class ValidationError extends Error {
    constructor(readonly errors: Record<string, string>) {
      super(
        Object.entries(errors)
          .map(([field, message]) => `${field}: ${message}`)
          .join(", "),
      );
    }
  }
  return {
    ValidationError,
    createNode: vi.fn(async (..._args: unknown[]) => ({ id: "n1" })),
    embedQuery: vi.fn(async (_text: string) => [0.2]),
    logError: vi.fn(),
    generateText: vi.fn(async () => ({ text: JSON.stringify([{ action: "create_memory", note: "Konrad uses Claude Max" }]) })),
  };
});

vi.mock("../../lib/accounts.ts", () => ({ getUserBySlackId: async () => ({ id: "konrad" }) }));
vi.mock("../../lib/agent-settings.ts", () => ({ channelLanguage: async () => ({ code: "en" }) }));
vi.mock("../../lib/inngest/client.ts", () => ({ EVENTS: {}, sendEvent: vi.fn() }));
vi.mock("../../lib/events/index.ts", () => ({ broadcast: vi.fn(), emit: vi.fn() }));
vi.mock("../../lib/facts.ts", () => ({
  addAccess: vi.fn(),
  overlappingAbsences: vi.fn(),
  putAbsence: vi.fn(),
  setFact: vi.fn(),
  upcomingAbsences: async () => [],
}));
vi.mock("../../lib/llm/index.ts", () => ({
  generateText: mocks.generateText,
  system: (text: string) => text,
  user: (text: string) => text,
}));
vi.mock("../../lib/memory/action-decider.ts", () => ({ decideAction: async () => null }));
vi.mock("../../lib/log.ts", () => ({
  logger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: mocks.logError }),
}));
vi.mock("../../lib/office/chat-presence.ts", () => ({ recordChatPresence: vi.fn(), releaseAwayDays: vi.fn() }));
vi.mock("../../lib/office/plan.ts", () => ({ refreshPlans: vi.fn() }));
vi.mock("../../lib/office/presence-store.ts", () => ({ recordVisit: vi.fn() }));
vi.mock("../../lib/office/visit-people.ts", () => ({ resolveVisitPeople: vi.fn() }));
vi.mock("../../lib/slack/api.ts", () => ({ addReaction: vi.fn(), post: vi.fn() }));
vi.mock("../../lib/voyage.ts", () => ({ embedQuery: mocks.embedQuery }));
vi.mock("../../lib/memory/access.ts", () => ({
  clientIdForProject: async () => null,
  ensureMembership: vi.fn(),
  getActiveMapping: async () => null,
  isPrivate: (levels: string | readonly string[]) =>
    typeof levels === "string" ? levels.startsWith("private/") : levels.some((l) => l.startsWith("private/")),
  privateLevel: (userId: string) => `private/${userId}`,
}));
vi.mock("../../lib/memory/channel-detector.ts", () => ({ detect: () => null, ensureMapping: async () => ["internal"] }));
vi.mock("../../lib/memory/nodes.ts", () => ({
  ValidationError: mocks.ValidationError,
  createNode: mocks.createNode,
  createLink: vi.fn(),
  deleteLinkAs: vi.fn(),
  deleteNodeAs: vi.fn(),
  escalateNoteAccess: vi.fn(),
}));
vi.mock("../../lib/memory/messages.ts", () => ({
  lastAssistantMessageBefore: async () => null,
  lastSentDmBefore: async () => null,
  newestPrior: () => null,
}));
vi.mock("../../lib/memory/projects.ts", () => ({ listProjects: async () => [] }));
vi.mock("../../lib/memory/pending.ts", () => ({
  peek: async () => ({ flag: null, ops: [] }),
  take: async () => ({ flag: null, ops: [] }),
  getConfirmation: vi.fn(),
  putConfirmation: vi.fn(),
  deleteConfirmation: vi.fn(),
}));

const { classifyBatch } = await import("../../lib/memory/classifier.ts");

const messages = [{ user: "UKONRAD", user_name: "Konrad", text: "I use Claude Max", ts: "1800000000.000100" }];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createNode.mockImplementation(async () => ({ id: "n1" }));
  mocks.embedQuery.mockImplementation(async () => [0.2]);
});

describe("classifier create_memory", () => {
  it("retries a failing embedding once before giving up on it", async () => {
    mocks.embedQuery.mockRejectedValueOnce(new Error("voyage down"));
    await classifyBatch(messages, "D1", null);
    expect(mocks.embedQuery).toHaveBeenCalledTimes(2);
    expect(mocks.createNode).toHaveBeenCalledWith("konrad", ["private/konrad"], expect.objectContaining({ embedding: [0.2] }));
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  it("saves the note without an embedding when embedding keeps failing", async () => {
    mocks.embedQuery.mockRejectedValue(new Error("voyage down"));
    await classifyBatch(messages, "D1", null);
    expect(mocks.embedQuery).toHaveBeenCalledTimes(2);
    expect(mocks.createNode).toHaveBeenCalledWith(
      "konrad",
      ["private/konrad"],
      expect.objectContaining({ content: "Konrad uses Claude Max", embedding: null }),
    );
    const [line] = mocks.logError.mock.calls[0] as [string];
    expect(line).toContain("channel=D1");
    expect(line).toContain("ts=1800000000.000100");
    expect(line).toContain("user=konrad");
    expect(line).toContain('writeAccess=["private/konrad"]');
    expect(line).toContain("agentFlagged=false");
    expect(line).toContain("voyage down");
    expect(line).not.toContain("Claude Max");
  });

  it("retries createNode once on a transient error", async () => {
    mocks.createNode.mockRejectedValueOnce(new Error("connection reset"));
    await classifyBatch(messages, "D1", null);
    expect(mocks.createNode).toHaveBeenCalledTimes(2);
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  it("does not retry a validation error and logs the failure with its context", async () => {
    mocks.createNode.mockRejectedValue(new mocks.ValidationError({ access: "should have at least 1 item(s)" }));
    await classifyBatch(messages, "D1", null);
    expect(mocks.createNode).toHaveBeenCalledTimes(1);
    const [line] = mocks.logError.mock.calls[0] as [string];
    expect(line).toContain("create_memory failed");
    expect(line).toContain("access: should have at least 1 item(s)");
  });

  it("logs a sanitized failure when a query error carries the note in its params", async () => {
    mocks.createNode.mockRejectedValue(new Error('Failed query: insert into "nodes" values ($1)\nparams: Konrad uses Claude Max'));
    await classifyBatch(messages, "D1", null);
    expect(mocks.createNode).toHaveBeenCalledTimes(2);
    const [line] = mocks.logError.mock.calls[0] as [string];
    expect(line).toContain("database query failed");
    expect(line).not.toContain("params");
    expect(line).not.toContain("Claude Max");
    expect(mocks.logError.mock.calls[0]).toHaveLength(1);
  });
});
