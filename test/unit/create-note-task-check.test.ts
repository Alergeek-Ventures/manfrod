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
    createNode: vi.fn(async (..._args: unknown[]) => ({ id: "new-note" })),
    flagMessage: vi.fn(async (..._args: unknown[]) => {}),
    addUpdate: vi.fn(async (..._args: unknown[]) => {}),
    embedQuery: vi.fn(async (_content: string) => [0.1]),
    logError: vi.fn(),
    logWarn: vi.fn(),
  };
});

vi.mock("../../lib/memory/nodes.ts", () => ({ createNode: mocks.createNode, ValidationError: mocks.ValidationError }));
vi.mock("../../lib/memory/pending.ts", () => ({ flagMessage: mocks.flagMessage }));
vi.mock("../../lib/tasks/index.ts", () => ({ addUpdate: mocks.addUpdate }));
vi.mock("../../lib/voyage.ts", () => ({ embedQuery: mocks.embedQuery }));
vi.mock("../../lib/log.ts", () => ({
  logger: () => ({ debug: vi.fn(), info: vi.fn(), warn: mocks.logWarn, error: mocks.logError }),
}));
vi.mock("../../lib/secrets.ts", () => ({
  runWithSecrets: (_use: unknown, input: unknown, run: (resolved: unknown) => Promise<unknown>) => run(input),
}));

type Tool = { execute: (input: unknown, ctx: unknown) => Promise<string>; description: string };
const createNote = (await import("../../agent/tools/create-note.ts")).default as unknown as Tool;

const TASK_ID = "00000000-0000-4000-8000-000000000001";
const CONTENT = "Konrad uses Claude Max, limit resets on Friday";

const ctx = (attributes: Record<string, string | string[]> = {}) => ({
  toolName: "create-note",
  session: {
    id: "s",
    auth: {
      current: {
        principalId: "franek",
        attributes: {
          userId: "franek",
          kind: "task",
          channelId: "D1",
          taskId: TASK_ID,
          writeAccess: ["private/franek"],
          readableLevels: ["private/franek", "internal"],
          proactive: "1",
          proactiveKey: `task:${TASK_ID}`,
          ...attributes,
        },
      },
      initiator: null,
    },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.createNode.mockImplementation(async () => ({ id: "new-note" }));
  mocks.flagMessage.mockImplementation(async () => {});
  mocks.addUpdate.mockImplementation(async () => {});
  mocks.embedQuery.mockImplementation(async () => [0.1]);
});

describe("create-note in a task check", () => {
  it("writes straight to the owner's space without queueing", async () => {
    const result = await createNote.execute({ content: CONTENT }, ctx());
    expect(result).toBe("Created note in slipbox: new-note");
    expect(mocks.createNode).toHaveBeenCalledWith("franek", ["private/franek"], { content: CONTENT, embedding: [0.1] });
    expect(mocks.flagMessage).not.toHaveBeenCalled();
  });

  it("falls back to the owner's private space when a legacy task stored no access", async () => {
    const result = await createNote.execute({ content: CONTENT }, ctx({ writeAccess: [], readableLevels: [] }));
    expect(result).toBe("Created note in slipbox: new-note");
    expect(mocks.createNode).toHaveBeenCalledWith("franek", ["private/franek"], { content: CONTENT, embedding: [0.1] });
  });

  it("saves into the owner's space when the facts come from someone else's reply to a send-dm", async () => {
    const result = await createNote.execute({ content: "Konrad replied: Claude Max, resets Friday" }, ctx({ slackUserId: "UFRANEK" }));
    expect(result).toContain("Created note");
    expect(mocks.createNode).toHaveBeenCalledWith(
      "franek",
      ["private/franek"],
      expect.objectContaining({ content: expect.stringContaining("Konrad") }),
    );
  });

  it("mentions the task-check use in its description", () => {
    expect(createNote.description).toContain("task check");
    expect(createNote.description).toContain("memory space of the conversation the task or job runs in");
  });
});

describe("create-note without a memory space", () => {
  it("refuses a background run with no write access and does not throw", async () => {
    const result = await createNote.execute(
      { content: CONTENT },
      ctx({ kind: "skill_channel", writeAccess: [], readableLevels: [], taskId: "", proactive: "", proactiveKey: "" }),
    );
    expect(mocks.createNode).not.toHaveBeenCalled();
    expect(result).toContain("this run has no memory space to write to");
    expect(result).toContain("The content was not saved anywhere");
    expect(mocks.logError).toHaveBeenCalledTimes(1);
  });
});

describe("create-note failures", () => {
  it("retries a transient createNode error once", async () => {
    mocks.createNode.mockRejectedValueOnce(new Error("connection reset"));
    const result = await createNote.execute({ content: CONTENT }, ctx());
    expect(result).toBe("Created note in slipbox: new-note");
    expect(mocks.createNode).toHaveBeenCalledTimes(2);
    expect(mocks.logError).not.toHaveBeenCalled();
  });

  it("does not retry a validation error", async () => {
    mocks.createNode.mockRejectedValue(new mocks.ValidationError({ content: "can't be blank" }));
    const result = await createNote.execute({ content: CONTENT }, ctx());
    expect(mocks.createNode).toHaveBeenCalledTimes(1);
    expect(result).toContain("content: can't be blank");
  });

  it("reports the concrete error and keeps the content as a progress note of the task", async () => {
    mocks.createNode.mockRejectedValue(new Error("connection reset"));
    const result = await createNote.execute({ content: CONTENT }, ctx());
    expect(mocks.createNode).toHaveBeenCalledTimes(2);
    expect(result).toContain("connection reset");
    expect(result).toContain('["private/franek"]');
    expect(result).toContain("user franek");
    expect(result).toContain(`task ${TASK_ID}`);
    expect(result).toContain(`run task:${TASK_ID}`);
    expect(result).toContain(`also kept as a progress note of task ${TASK_ID}`);
    expect(result).toContain("Include the unsaved content");
    expect(mocks.addUpdate).toHaveBeenCalledWith(TASK_ID, expect.stringContaining(CONTENT));
    expect(mocks.logError).toHaveBeenCalledTimes(1);
    const [line] = mocks.logError.mock.calls[0] as [string];
    expect(line).toContain("create-note");
    expect(line).toContain("kind=task");
    expect(line).toContain("user=franek");
    expect(line).toContain("channel=D1");
    expect(line).toContain(`task=${TASK_ID}`);
    expect(line).toContain('access=["private/franek"]');
    expect(line).toContain("connection reset");
    expect(line).toContain(`contentLength=${CONTENT.length}`);
    expect(line).not.toContain(CONTENT);
  });

  it("retries a failing embedding once before giving up on it", async () => {
    mocks.embedQuery.mockRejectedValueOnce(new Error("voyage down"));
    const result = await createNote.execute({ content: CONTENT }, ctx());
    expect(mocks.embedQuery).toHaveBeenCalledTimes(2);
    expect(mocks.createNode).toHaveBeenCalledWith("franek", ["private/franek"], { content: CONTENT, embedding: [0.1] });
    expect(result).toBe("Created note in slipbox: new-note");
  });

  it("saves the note without an embedding when embedding keeps failing", async () => {
    mocks.embedQuery.mockRejectedValue(new Error("voyage down"));
    const result = await createNote.execute({ content: CONTENT }, ctx());
    expect(mocks.embedQuery).toHaveBeenCalledTimes(2);
    expect(mocks.createNode).toHaveBeenCalledWith("franek", ["private/franek"], { content: CONTENT, embedding: null });
    expect(result).toContain("Created note in slipbox: new-note");
    expect(result).toContain("without an embedding");
    expect(mocks.addUpdate).not.toHaveBeenCalled();
  });

  it("never puts query params with the note content into the log or the result", async () => {
    const failure = new Error(`Failed query: insert into "nodes" values ($1)\nparams: ${CONTENT}`, {
      cause: Object.assign(new Error("connection terminated"), { name: "PostgresError", code: "57P01" }),
    });
    mocks.createNode.mockRejectedValue(failure);
    const result = await createNote.execute({ content: CONTENT }, ctx());
    expect(result).toContain("PostgresError: connection terminated (code 57P01)");
    expect(result).not.toContain("params");
    expect(result).not.toContain("insert into");
    const [line] = mocks.logError.mock.calls[0] as [string];
    expect(line).not.toContain("params");
    expect(line).not.toContain(CONTENT);
    expect(mocks.logError.mock.calls[0]).toHaveLength(1);
  });

  it("says the content was not saved anywhere when there is no task to keep it in", async () => {
    mocks.createNode.mockRejectedValue(new Error("connection reset"));
    const result = await createNote.execute({ content: CONTENT }, ctx({ taskId: "", kind: "trigger" }));
    expect(result).toContain("connection reset");
    expect(result).toContain("The content was not saved anywhere");
    expect(result).toContain("Include the unsaved content");
    expect(mocks.addUpdate).not.toHaveBeenCalled();
  });

  it("says so and logs when keeping the content as a progress note fails too", async () => {
    mocks.createNode.mockRejectedValue(new Error("connection reset"));
    mocks.addUpdate.mockRejectedValue(new Error("db down"));
    const result = await createNote.execute({ content: CONTENT }, ctx());
    expect(result).toContain("The content was not saved anywhere");
    expect(mocks.logError).toHaveBeenCalledTimes(2);
  });
});

describe("create-note in a conversation", () => {
  const message = { messageTs: "1800000000.000100", kind: "slack", taskId: "", proactive: "", proactiveKey: "" };

  it("queues the note for the background memory", async () => {
    const result = await createNote.execute({ content: CONTENT }, ctx(message));
    expect(mocks.flagMessage).toHaveBeenCalledWith("D1", "1800000000.000100", "create_memory", { content: CONTENT });
    expect(mocks.createNode).not.toHaveBeenCalled();
    expect(result).toContain("Queued");
  });

  it("writes directly when queueing throws", async () => {
    mocks.flagMessage.mockRejectedValue(new Error("redis down"));
    const result = await createNote.execute({ content: CONTENT }, ctx(message));
    expect(result).toBe("Created note in slipbox: new-note");
    expect(mocks.createNode).toHaveBeenCalledWith("franek", ["private/franek"], { content: CONTENT, embedding: [0.1] });
    expect(mocks.logError).toHaveBeenCalledTimes(1);
  });
});
