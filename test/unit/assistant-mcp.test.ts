import { PgDialect } from "drizzle-orm/pg-core";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  selectRows: [] as unknown[],
  inserts: [] as unknown[],
  wheres: [] as unknown[],
  updateRows: [] as unknown[],
  queries: 0,
}));

vi.mock("../../lib/db/index.ts", async (importOriginal) => {
  const chain = (rows: () => unknown) => {
    const node: Record<string, unknown> = {};
    for (const method of ["select", "from", "orderBy", "limit", "set", "returning"]) node[method] = () => node;
    node.values = (values: unknown) => {
      fake.inserts.push(values);
      return node;
    };
    node.where = (clause: unknown) => {
      fake.wheres.push(clause);
      return node;
    };
    node.then = (resolve: (value: unknown) => unknown) => resolve(rows());
    return node;
  };
  return {
    ...(await importOriginal<typeof import("../../lib/db/index.ts")>()),
    db: {
      select: () => {
        fake.queries += 1;
        return chain(() => fake.selectRows);
      },
      insert: () => chain(() => fake.selectRows),
      update: () => chain(() => fake.updateRows),
    },
  };
});

const tokens = await import("../../lib/assistant-mcp/tokens.ts");
const { awaitReply, endedTurn, lastTurnStart, turnInFlight } = await import("../../lib/assistant-mcp/reply.ts");

beforeEach(() => {
  fake.selectRows = [];
  fake.inserts = [];
  fake.wheres = [];
  fake.updateRows = [];
  fake.queries = 0;
});

const T1 = "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f";

describe("assistant MCP tokens", () => {
  it("generates prefixed random tokens and hashes them with sha256", () => {
    const first = tokens.generateToken();
    expect(first.startsWith("mfd_")).toBe(true);
    expect(first).not.toBe(tokens.generateToken());
    expect(tokens.looksLikeToken(first)).toBe(true);
    expect(tokens.hashToken("mfd_x")).toBe(createHash("sha256").update("mfd_x").digest("hex"));
    expect(tokens.hashToken("mfd_x")).toBe(tokens.hashToken("mfd_x"));
  });

  it("stores only the hash and a short prefix of a new token", async () => {
    fake.selectRows = [{ total: 0 }];
    const created = await tokens.createToken("user-a", "  My assistant  ");
    if (!created.ok) throw new Error("expected a token");
    const [stored] = fake.inserts as Record<string, unknown>[];
    expect(stored).toMatchObject({ userId: "user-a", name: "My assistant", tokenHash: tokens.hashToken(created.token) });
    expect(stored!.tokenPrefix).toBe(created.token.slice(0, 12));
    expect(JSON.stringify(stored)).not.toContain(created.token);
  });

  it("refuses empty names, long names and more than five active tokens", async () => {
    fake.selectRows = [{ total: 0 }];
    expect((await tokens.createToken("user-a", "   ")).ok).toBe(false);
    expect((await tokens.createToken("user-a", "x".repeat(61))).ok).toBe(false);
    fake.selectRows = [{ total: 5 }];
    expect((await tokens.createToken("user-a", "ok")).ok).toBe(false);
    expect(fake.inserts).toEqual([]);
  });

  it("does not query for tokens that cannot be ours", async () => {
    for (const token of ["", "abc", "Bearer", "mfd_short", `xyz_${"a".repeat(43)}`, `mfd_${"a".repeat(43)} `, `mfd_${"a".repeat(44)}`]) {
      expect(await tokens.findActiveToken(token)).toBeNull();
    }
    expect(fake.queries).toBe(0);
  });

  it("looks up a well-formed token by its hash among active tokens", async () => {
    fake.selectRows = [{ id: "t1", userId: "user-a" }];
    const token = tokens.generateToken();
    expect(await tokens.findActiveToken(token)).toEqual({ id: "t1", userId: "user-a" });
    const query = new PgDialect().sqlToQuery(fake.wheres[0] as never);
    expect(query.params).toContain(tokens.hashToken(token));
    expect(query.sql).toContain('"revoked_at" is null');
  });

  it("revokes only the caller's own active token", async () => {
    fake.updateRows = [{ id: T1 }];
    expect(await tokens.revokeToken("user-a", T1)).toBe(true);
    const query = new PgDialect().sqlToQuery(fake.wheres[0] as never);
    expect(query.params).toEqual(expect.arrayContaining([T1, "user-a"]));
    expect(query.sql).toContain('"user_id"');
    expect(query.sql).toContain('"revoked_at" is null');
    fake.updateRows = [];
    expect(await tokens.revokeToken("user-b", T1)).toBe(false);
  });

  it("does not query when the token id is not a UUID", async () => {
    fake.updateRows = [{ id: "x" }];
    for (const id of ["", "t1", "1; drop table users", `${T1}x`]) expect(await tokens.revokeToken("user-a", id)).toBe(false);
    expect(fake.wheres).toEqual([]);
  });
});

async function* stream(events: { type: string; data?: Record<string, unknown> }[], hang = false) {
  for (const event of events) yield event;
  if (hang) await new Promise(() => undefined);
}

describe("awaitReply", () => {
  it("returns the last final message of a completed turn and ignores tool-call messages", async () => {
    const result = await awaitReply(
      stream([
        { type: "turn.started" },
        { type: "message.completed", data: { message: "let me check", finishReason: "tool-calls" } },
        { type: "message.completed", data: { message: "Done", finishReason: "stop" } },
        { type: "turn.completed" },
        { type: "message.completed", data: { message: "after the end", finishReason: "stop" } },
      ]),
      Date.now() + 1000,
    );
    expect(result).toMatchObject({ status: "completed", reply: "Done" });
  });

  it("ignores the events of an earlier turn that ends before ours starts", async () => {
    const result = await awaitReply(
      stream([
        { type: "message.completed", data: { message: "old", finishReason: "stop" } },
        { type: "turn.completed" },
        { type: "turn.started" },
        { type: "message.completed", data: { message: "new", finishReason: "stop" } },
        { type: "turn.completed" },
      ]),
      Date.now() + 1000,
    );
    expect(result).toMatchObject({ status: "completed", reply: "new" });
  });

  it("keeps waiting while only an earlier turn's events arrive", async () => {
    const result = await awaitReply(
      stream([{ type: "message.completed", data: { message: "old", finishReason: "stop" } }, { type: "turn.completed" }], true),
      Date.now() + 30,
    );
    expect(result).toMatchObject({ status: "working", reply: "" });
  });

  it("reports failures and cancelled turns", async () => {
    for (const type of ["turn.failed", "turn.cancelled", "session.failed"]) {
      expect((await awaitReply(stream([{ type: "turn.started" }, { type }]), Date.now() + 1000)).status).toBe("failed");
    }
  });

  it("stops with input_required when a turn waits on a person and keeps going when it waits on tasks", async () => {
    const waiting = await awaitReply(
      stream([
        { type: "turn.started", data: { turnId: "t1" } },
        { type: "message.completed", data: { message: "Which one?", finishReason: "stop" } },
        { type: "turn.waiting", data: { on: "input", turnId: "t1" } },
      ]),
      Date.now() + 1000,
    );
    expect(waiting).toEqual({ status: "input_required", reply: "Which one?", turnId: "t1" });
    const resumed = await awaitReply(
      stream([
        { type: "turn.started" },
        { type: "turn.waiting", data: { on: "tasks" } },
        { type: "message.completed", data: { message: "Done", finishReason: "stop" } },
        { type: "turn.completed" },
      ]),
      Date.now() + 1000,
    );
    expect(resumed).toMatchObject({ status: "completed", reply: "Done" });
  });

  it("ignores a wait of another turn and a wait on tasks", async () => {
    const result = await awaitReply(
      stream([
        { type: "turn.started", data: { turnId: "t2" } },
        { type: "turn.waiting", data: { on: "input", turnId: "t1" } },
        { type: "turn.waiting", data: { on: "tasks", turnId: "t2" } },
        { type: "message.completed", data: { message: "ok", finishReason: "stop" } },
        { type: "turn.completed", data: { turnId: "t2" } },
      ]),
      Date.now() + 1000,
    );
    expect(result).toEqual({ status: "completed", reply: "ok", turnId: "t2" });
  });

  it("does not end a turn on session events other than failure", async () => {
    const result = await awaitReply(
      stream([{ type: "turn.started" }, { type: "session.waiting" }, { type: "session.completed" }], true),
      Date.now() + 30,
    );
    expect(result.status).toBe("working");
  });

  it("returns working when the deadline passes first and releases the stream", async () => {
    let released = false;
    const events = {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise<never>(() => undefined),
          return: async () => {
            released = true;
            return { done: true as const, value: undefined };
          },
        };
      },
    };
    const result = await awaitReply(events, Date.now() + 20);
    expect(result).toMatchObject({ status: "working", reply: "" });
    expect(released).toBe(true);
  });

  it("knows whether the last turn is still running", () => {
    expect(turnInFlight([])).toBe(false);
    expect(turnInFlight([{ type: "turn.started" }])).toBe(true);
    expect(turnInFlight([{ type: "turn.started" }, { type: "turn.completed" }])).toBe(false);
    expect(turnInFlight([{ type: "turn.started" }, { type: "turn.cancelled" }])).toBe(false);
    expect(turnInFlight([{ type: "turn.started" }, { type: "session.failed" }])).toBe(false);
    expect(turnInFlight([{ type: "turn.started" }, { type: "turn.waiting", data: { on: "tasks" } }])).toBe(true);
    expect(turnInFlight([{ type: "turn.started" }, { type: "turn.waiting", data: { on: "input" } }])).toBe(true);
    expect(turnInFlight([{ type: "turn.started" }, { type: "turn.waiting", data: { on: "input" } }, { type: "turn.cancelled" }])).toBe(
      false,
    );
  });

  it("reads the result of an ended turn from history", () => {
    expect(endedTurn([{ type: "turn.started" }])).toBeNull();
    expect(
      endedTurn([
        { type: "turn.started", data: { turnId: "t1" } },
        { type: "message.completed", data: { message: "Hi", finishReason: "stop" } },
        { type: "turn.completed" },
      ]),
    ).toEqual({ status: "completed", reply: "Hi", turnId: "t1" });
    expect(endedTurn([{ type: "turn.started" }, { type: "turn.failed" }])?.status).toBe("failed");
    expect(endedTurn([{ type: "turn.started" }, { type: "turn.cancelled" }])?.status).toBe("failed");
    expect(endedTurn([{ type: "turn.started" }, { type: "turn.waiting", data: { on: "input" } }, { type: "turn.cancelled" }])?.status).toBe(
      "input_required",
    );
  });

  it("finds the last turn start", () => {
    expect(
      lastTurnStart([{ type: "turn.started" }, { type: "turn.completed" }, { type: "turn.started" }, { type: "message.completed" }]),
    ).toBe(2);
    expect(lastTurnStart([])).toBe(-1);
  });
});
