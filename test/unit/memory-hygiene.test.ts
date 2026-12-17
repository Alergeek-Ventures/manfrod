import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Node } from "../../lib/db/schema.ts";
import { classifierRules, MEMORY_ACTIONS } from "../../lib/memory/action-decider.ts";
import { applyPendingFlag } from "../../lib/memory/classifier.ts";
import { hasPastIsoDate } from "../../lib/memory/nodes.ts";
import { buildContext, fitContext } from "../../lib/memory/search.ts";
import { READ_ONLY_TOOLS } from "../../lib/rehearsal/guard.ts";

const store = vi.hoisted(() => ({
  notes: new Map<string, { id: string; userId: string; access: string[]; content: string }>(),
  souls: new Set<string>(),
}));

const nodesMock = vi.hoisted(() => ({
  isSoul: vi.fn(async (id: string) => store.souls.has(id)),
  getNodeAccessible: vi.fn(async (levels: string[], id: string) => {
    const node = store.notes.get(id);
    return node && node.access.some((level) => levels.includes(level)) ? node : null;
  }),
  canModify: (node: { userId: string }, actor: { userId: string; readableLevels: string[] }) =>
    node.userId === actor.userId || actor.readableLevels.includes("internal"),
  createNode: vi.fn(async () => ({ id: "created-1" })),
  updateNodeAs: vi.fn(async (_actor: unknown, id: string, attrs: { content: string }) => ({
    ok: true as const,
    node: { id, content: attrs.content },
  })),
}));

const pendingMock = vi.hoisted(() => ({
  flagMessage: vi.fn(async () => {}),
}));

const embedMock = vi.hoisted(() => vi.fn(async () => [0.1, 0.2]));

vi.mock("../../lib/memory/nodes.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/memory/nodes.ts")>();
  return { ...actual, ...nodesMock };
});
vi.mock("../../lib/memory/pending.ts", () => pendingMock);
vi.mock("../../lib/voyage.ts", () => ({ embedQuery: embedMock }));
vi.mock("../../lib/secrets.ts", () => ({
  runWithSecrets: (_use: unknown, input: unknown, run: (resolved: unknown) => Promise<unknown>) => run(input),
}));

type Tool = { execute: (input: unknown, ctx: unknown) => Promise<string>; deferred?: boolean };
const createNote = (await import("../../agent/tools/create-note.ts")).default as unknown as Tool;
const updateNote = (await import("../../agent/tools/update-note.ts")).default as unknown as Tool;

const toolContext = (
  overrides: {
    userId?: string;
    readableLevels?: string[];
    writeAccess?: string[];
    messageTs?: string | null;
  } = {},
) => ({
  toolName: "test",
  session: {
    id: "s",
    auth: {
      current: {
        principalId: overrides.userId ?? "u1",
        attributes: {
          userId: overrides.userId ?? "u1",
          kind: "slack",
          readableLevels: overrides.readableLevels ?? ["private/u1", "internal", "external/all"],
          writeAccess: overrides.writeAccess ?? ["private/u1"],
          channelId: "D1",
          threadTs: "1800000000.000100",
          ...(overrides.messageTs === null ? {} : { messageTs: overrides.messageTs ?? "1800000000.000100" }),
        },
      },
      initiator: null,
    },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  store.notes = new Map([
    ["own-note", { id: "own-note", userId: "u1", access: ["external/acme"], content: "Old text" }],
    ["other-client", { id: "other-client", userId: "u2", access: ["external/acme"], content: "Other text" }],
    ["team-note", { id: "team-note", userId: "u2", access: ["internal"], content: "Team text" }],
    ["soul-note", { id: "soul-note", userId: "u1", access: ["private/u1"], content: "Soul" }],
  ]);
  store.souls = new Set(["soul-note"]);
});

describe("fitContext and buildContext", () => {
  it("includes each note's YYYY-MM-DD date and staleness warning", () => {
    const sample = [
      {
        id: "n1",
        content: "Konrad uses 60% of Claude quota.",
        insertedAt: new Date("2026-11-10T10:00:00Z"),
        updatedAt: new Date("2026-12-05T12:00:00Z"),
        contentUpdatedAt: null,
      },
    ] as unknown as Node[];

    const { lines } = fitContext(sample);
    expect(lines).toEqual(["- [n1] (2026-11-10) Konrad uses 60% of Claude quota."]);
    const built = buildContext(sample);
    expect(built).toContain("saved date");
    expect(built).toContain("older notes may be outdated");
    expect(built).toContain("(2026-11-10)");
  });
});

describe("hasPastIsoDate", () => {
  it("detects past ISO dates and ignores today or future dates", () => {
    expect(hasPastIsoDate("Deadline was 2026-12-01 for release", "2026-12-17")).toBe(true);
    expect(hasPastIsoDate("Scheduled on 2026-12-17", "2026-12-17")).toBe(false);
    expect(hasPastIsoDate("Scheduled on 2026-12-20", "2026-12-17")).toBe(false);
    expect(hasPastIsoDate("No dates here", "2026-12-17")).toBe(false);
  });
});

describe("classifier actions", () => {
  it("offers Jev only actions the classifier prompt describes", () => {
    const { criteria } = classifierRules();
    expect(MEMORY_ACTIONS.filter((action) => criteria[action] === "")).toEqual([]);
    expect(MEMORY_ACTIONS).not.toContain("create_meeting");
  });

  it("takes write_access only from the agent's flag, never from the model", () => {
    const result = { action: "create_memory", note: "x", write_access: ["external/all"] };
    expect(applyPendingFlag(null, result)[1]).not.toHaveProperty("write_access");
    expect(applyPendingFlag({ action: "create_memory" }, result)[1]).not.toHaveProperty("write_access");
    expect(applyPendingFlag({ action: "create_memory", write_access: ["internal"] }, result)[1].write_access).toEqual(["internal"]);
  });
});

describe("create-note visibility", () => {
  it("refuses visibility 'internal' in external client channels", async () => {
    const out = await createNote.execute(
      { content: "Client note", visibility: "internal" },
      toolContext({ readableLevels: ["external/acme", "external/all"], writeAccess: ["internal", "external/acme"] }),
    );
    expect(out).toContain("Refused");
    expect(pendingMock.flagMessage).not.toHaveBeenCalled();
    expect(nodesMock.createNode).not.toHaveBeenCalled();
  });

  it("queues write_access ['internal'] when visibility 'internal' is used in an internal DM", async () => {
    const out = await createNote.execute({ content: "Szymon does not use Codex.", visibility: "internal" }, toolContext());
    expect(out).toContain("Queued");
    expect(pendingMock.flagMessage).toHaveBeenCalledWith("D1", "1800000000.000100", "create_memory", {
      content: "Szymon does not use Codex.",
      write_access: ["internal"],
    });
  });

  it("creates directly with ['internal'] when non-flaggable", async () => {
    const out = await createNote.execute({ content: "Team fact", visibility: "internal" }, toolContext({ messageTs: null }));
    expect(out).toBe("Created note in slipbox: created-1");
    expect(nodesMock.createNode).toHaveBeenCalledWith("u1", ["internal"], { content: "Team fact", embedding: [0.1, 0.2] });
  });
});

describe("update-note", () => {
  it("refuses soul notes", async () => {
    const out = await updateNote.execute({ id: "soul-note", content: "Hacked" }, toolContext());
    expect(out).toContain("is a soul");
    expect(out).toContain("update-soul");
    expect(nodesMock.updateNodeAs).not.toHaveBeenCalled();
  });

  it("refuses notes outside readableLevels", async () => {
    const out = await updateNote.execute(
      { id: "team-note", content: "Edited" },
      toolContext({ readableLevels: ["external/acme", "external/all"] }),
    );
    expect(out).toBe("Note not found: team-note");
    expect(nodesMock.updateNodeAs).not.toHaveBeenCalled();
  });

  it("refuses editing another person's note in a client channel", async () => {
    const out = await updateNote.execute(
      { id: "other-client", content: "Edited" },
      toolContext({ readableLevels: ["external/acme", "external/all"] }),
    );
    expect(out).toContain("only edit your own notes");
    expect(nodesMock.updateNodeAs).not.toHaveBeenCalled();
  });

  it("updates and re-embeds accessible team notes", async () => {
    const out = await updateNote.execute({ id: "team-note", content: "Updated team text" }, toolContext());
    expect(out).toBe("Updated note: team-note");
    expect(embedMock).toHaveBeenCalledWith("Updated team text");
    expect(nodesMock.updateNodeAs).toHaveBeenCalledWith(
      { userId: "u1", readableLevels: ["private/u1", "internal", "external/all"] },
      "team-note",
      { content: "Updated team text", embedding: [0.1, 0.2] },
    );
  });
});

describe("rehearsal read-only guard", () => {
  it("includes list-absences and excludes removed fact tools", () => {
    expect(READ_ONLY_TOOLS.has("list-absences")).toBe(true);
    expect(READ_ONLY_TOOLS.has("list-facts")).toBe(false);
    expect(READ_ONLY_TOOLS.has("get-fact")).toBe(false);
  });
});

describe("notes memory provider", () => {
  it("skips auto-recall on trigger runs", async () => {
    const notesMemory = (await import("../../agent/memory/notes.ts")).default as unknown as {
      provider: { recall: { "turn.started": (ctx: unknown) => Promise<unknown> } };
    };
    const result = await notesMemory.provider.recall["turn.started"]({
      turn: { input: "Long recurring job instructions" },
      session: {
        id: "s",
        auth: {
          current: {
            principalId: "u1",
            attributes: { userId: "u1", kind: "trigger", readableLevels: ["private/u1", "internal"] },
          },
          initiator: null,
        },
      },
    });
    expect(result).toBeNull();
  });
});
