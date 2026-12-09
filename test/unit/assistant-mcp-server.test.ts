import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  tokens: new Map<string, { id: string; userId: string }>(),
  users: new Map<string, Record<string, unknown>>(),
  slack: "active" as "active" | "deleted" | "api_error" | "throws" | "no_user" | "other_id" | "deleted_unknown" | "user_null",
  lookups: [] as unknown[][],
  recent: 0,
  rows: [] as Record<string, unknown>[],
  touched: [] as string[],
  access: [] as unknown[][],
}));

vi.mock("../../lib/assistant-mcp/tokens.ts", () => ({
  findActiveToken: async (token: string) => state.tokens.get(token) ?? null,
  touchToken: async (id: string) => {
    state.touched.push(id);
  },
}));
vi.mock("../../lib/accounts.ts", () => ({ getUser: async (id: string) => state.users.get(id) ?? null }));
vi.mock("../../lib/slack/api.ts", () => ({
  get: async (...args: unknown[]) => {
    state.lookups.push(args);
    if (state.slack === "throws") throw new Error("network down");
    if (state.slack === "api_error") return { ok: false, error: "ratelimited" };
    const id = (args[1] as { user: string }).user;
    if (state.slack === "no_user") return { ok: true, body: {} };
    if (state.slack === "user_null") return { ok: true, body: { user: null } };
    if (state.slack === "other_id") return { ok: true, body: { user: { id: "Sother", deleted: false } } };
    if (state.slack === "deleted_unknown") return { ok: true, body: { user: { id } } };
    return { ok: true, body: { user: { id, deleted: state.slack === "deleted" } } };
  },
}));
vi.mock("../../lib/memory/access.ts", () => ({
  resolveAccess: async (...args: unknown[]) => {
    state.access.push(args);
    return { readableLevels: ["internal", `private:${String(args[0])}`], writeAccess: [`private:${String(args[0])}`] };
  },
}));
vi.mock("../../lib/db/index.ts", async (importOriginal) => {
  const dialect = new PgDialect();
  const paramsOf = (clause: unknown) => dialect.sqlToQuery(clause as never).params as unknown[];
  const make = (settle: (this: { values: Record<string, unknown> | null }, clause: unknown) => unknown) => {
    let clause: unknown = null;
    let values: Record<string, unknown> | null = null;
    const node: Record<string, unknown> = {};
    for (const method of ["from", "orderBy", "limit", "returning"]) node[method] = () => node;
    node.values = (given: Record<string, unknown>) => {
      values = given;
      return node;
    };
    node.set = (given: Record<string, unknown>) => {
      values = given;
      return node;
    };
    node.where = (given: unknown) => {
      clause = given;
      return node;
    };
    node.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
      Promise.resolve()
        .then(() => settle.call({ values }, clause))
        .then(resolve, reject);
    return node;
  };
  return {
    ...(await importOriginal<typeof import("../../lib/db/index.ts")>()),
    db: {
      select: () =>
        make((clause) => {
          const params = paramsOf(clause);
          const counted = state.rows.filter(
            (row) => params.includes(row.tokenId) && params.includes(row.tool) && row.outcome !== "rate_limited",
          );
          return [{ total: state.recent + counted.length }];
        }),
      insert: () => {
        const node = make(function (this: { values: Record<string, unknown> | null }) {
          if (!this.values || !("tool" in this.values)) return [{ id: "other" }];
          const row = { id: `call-${state.rows.length + 1}`, ...this.values };
          state.rows.push(row);
          return [{ id: row.id }];
        });
        return node;
      },
      update: () =>
        make(function (this: { values: Record<string, unknown> | null }, clause) {
          const row = state.rows.find((candidate) => paramsOf(clause).includes(candidate.id));
          if (row) Object.assign(row, this.values);
          return [];
        }),
    },
  };
});

const { handleMcpRequest } = await import("../../lib/assistant-mcp/server.ts");

const TOKEN_A = `mfd_${"a".repeat(43)}`;
const TOKEN_B = `mfd_${"b".repeat(43)}`;

const defaultEvents = async (_sessionId: string, _start: number, _follow: boolean, _signal: AbortSignal) =>
  (async function* (): AsyncGenerator<{ type: string; data?: Record<string, unknown> }> {
    yield { type: "turn.started" };
    yield { type: "message.completed", data: { message: "Hello from Manfrod", finishReason: "stop" } };
    yield { type: "turn.completed" };
  })();

const sends: { address: string; message: string; auth: Record<string, unknown>; context: string[] }[] = [];
const runtime = {
  tailIndex: vi.fn(async (_address: string): Promise<{ sessionId: string; index: number } | null> => null),
  send: vi.fn(async (address: string, message: string, auth: unknown, context: string[]) => {
    sends.push({ address, message, auth: auth as Record<string, unknown>, context });
    return "session-1";
  }),
  cancel: vi.fn(async (_sessionId: string) => undefined),
  events: vi.fn(defaultEvents),
};

const user = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  slackId: `S${id}`,
  slackDmChannelId: `D${id}`,
  banned: false,
  role: "admin",
  ...extra,
});

function call(name: string, args: Record<string, unknown>, token: string | null = TOKEN_A, method = "POST") {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (token) headers.authorization = `Bearer ${token}`;
  return new Request("https://manfrod.test/eve/v1/assistant/mcp", {
    method,
    headers,
    body:
      method === "POST" ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) : undefined,
  });
}

const handle = (request: Request, replyTimeoutMs = 1000) => handleMcpRequest(request, { runtime, replyTimeoutMs });

async function result(response: Response) {
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    result: { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };
  };
  return body.result;
}

beforeEach(() => {
  state.tokens = new Map([
    [TOKEN_A, { id: "token-a", userId: "a" }],
    [TOKEN_B, { id: "token-b", userId: "b" }],
  ]);
  state.users = new Map([
    ["a", user("a")],
    ["b", user("b", { role: "" })],
  ]);
  state.slack = "active";
  state.lookups = [];
  state.recent = 0;
  state.rows = [];
  state.touched = [];
  state.access = [];
  sends.length = 0;
  runtime.send.mockClear();
  runtime.tailIndex.mockClear();
  runtime.events.mockReset();
  runtime.events.mockImplementation(defaultEvents);
  runtime.tailIndex.mockReset();
  runtime.tailIndex.mockImplementation(async () => null);
  runtime.send.mockReset();
  runtime.send.mockImplementation(async (address: string, message: string, auth: unknown, context: string[]) => {
    sends.push({ address, message, auth: auth as Record<string, unknown>, context });
    return "session-1";
  });
  runtime.cancel.mockClear();
});

describe("assistant MCP authentication", () => {
  const rejected = async (request: Request) => {
    const response = await handle(request);
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe('Bearer realm="manfrod"');
    expect(await response.json()).toEqual({ error: "unauthorized" });
    expect(runtime.send).not.toHaveBeenCalled();
    expect(state.rows).toEqual([]);
  };

  it("rejects a request without an Authorization header", async () => {
    await rejected(call("ask_manfrod", { message: "hi" }, null));
  });

  it("rejects non-Bearer schemes and malformed tokens", async () => {
    for (const value of [`Basic ${TOKEN_A}`, TOKEN_A, "Bearer", "Bearer not-a-token", `Bearer ${TOKEN_A} extra`]) {
      const request = call("ask_manfrod", { message: "hi" }, null);
      request.headers.set("authorization", value);
      await rejected(request);
    }
  });

  it("rejects unknown and revoked tokens", async () => {
    await rejected(call("ask_manfrod", { message: "hi" }, `mfd_${"c".repeat(43)}`));
    state.tokens.delete(TOKEN_A);
    await rejected(call("ask_manfrod", { message: "hi" }));
  });

  it("rejects a token whose owner is banned or no longer exists", async () => {
    state.users.set("a", user("a", { banned: true }));
    await rejected(call("ask_manfrod", { message: "hi" }));
    state.users.delete("a");
    await rejected(call("ask_manfrod", { message: "hi" }));
    expect(state.touched).toEqual([]);
  });

  it("rejects a token whose owner is deactivated in Slack, checked fresh on every request", async () => {
    state.slack = "deleted";
    await rejected(call("ask_manfrod", { message: "hi" }));
    state.slack = "active";
    await result(await handle(call("ask_manfrod", { message: "hi" })));
    await result(await handle(call("ask_manfrod", { message: "hi" })));
    expect(state.lookups).toEqual([
      ["users.info", { user: "Sa" }],
      ["users.info", { user: "Sa" }],
      ["users.info", { user: "Sa" }],
    ]);
  });

  it("fails closed when the Slack lookup fails", async () => {
    state.slack = "api_error";
    await rejected(call("ask_manfrod", { message: "hi" }));
    state.slack = "throws";
    await rejected(call("ask_manfrod", { message: "hi" }));
    expect(state.touched).toEqual([]);
  });

  it("rejects a malformed users.info answer", async () => {
    for (const slack of ["no_user", "user_null", "other_id", "deleted_unknown"] as const) {
      state.slack = slack;
      await rejected(call("ask_manfrod", { message: "hi" }));
    }
    expect(state.touched).toEqual([]);
  });

  it("answers 401 for every method", async () => {
    await rejected(call("ask_manfrod", {}, null, "GET"));
    await rejected(call("ask_manfrod", {}, null, "DELETE"));
  });

  it("records the last use of an accepted token", async () => {
    await result(await handle(call("ask_manfrod", { message: "hi" })));
    expect(state.touched).toEqual(["token-a"]);
  });
});

describe("assistant MCP permission scoping", () => {
  it("runs the turn as the token owner with the access of their DM and no role", async () => {
    const reply = await result(await handle(call("ask_manfrod", { message: "What are my notes?", conversation_id: "conv-1" })));
    expect(reply.structuredContent).toEqual({ conversation_id: "conv-1", status: "completed", reply: "Hello from Manfrod" });
    expect(reply.content[0]!.text).toBe("Hello from Manfrod\n\nconversation_id: conv-1");
    expect(state.access).toEqual([["a", "Da"]]);
    expect(sends).toHaveLength(1);
    const [sent] = sends;
    expect(sent!.address).toBe("assistant-mcp:a:conv-1");
    expect(sent!.message).toBe("What are my notes?");
    expect(sent!.context).toHaveLength(1);
    expect(sent!.auth).toMatchObject({ principalId: "a", principalType: "user", authenticator: "manfrod" });
    expect(sent!.auth.attributes).toEqual({
      userId: "a",
      slackUserId: "Sa",
      kind: "assistant_mcp",
      channelId: "Da",
      readableLevels: ["internal", "private:a"],
      writeAccess: ["private:a"],
    });
    expect(JSON.stringify(sent!.auth)).not.toMatch(/role|admin/i);
  });

  it("puts another person's conversation id under their own address", async () => {
    await handle(call("ask_manfrod", { message: "hi", conversation_id: "shared-id" }, TOKEN_A));
    await handle(call("ask_manfrod", { message: "hi", conversation_id: "shared-id" }, TOKEN_B));
    expect(sends.map((sent) => sent.address)).toEqual(["assistant-mcp:a:shared-id", "assistant-mcp:b:shared-id"]);
    expect(sends[1]!.auth.attributes).toMatchObject({ userId: "b", channelId: "Db", readableLevels: ["internal", "private:b"] });
  });

  it("cannot read another person's conversation", async () => {
    runtime.tailIndex.mockImplementation(async (address) => (address === "assistant-mcp:a:secret" ? { sessionId: "s", index: 3 } : null));
    const reply = await result(await handle(call("get_manfrod_reply", { conversation_id: "secret" }, TOKEN_B)));
    expect(reply.isError).toBe(true);
    expect(runtime.tailIndex).toHaveBeenCalledWith("assistant-mcp:b:secret");
    expect(runtime.events).not.toHaveBeenCalled();
    runtime.tailIndex.mockImplementation(async () => null);
  });

  it("generates a conversation id and continues from the end of the recorded events", async () => {
    runtime.tailIndex.mockImplementationOnce(async () => ({ sessionId: "session-1", index: 7 }));
    const reply = await result(await handle(call("ask_manfrod", { message: "again", conversation_id: "conv-2" })));
    expect(runtime.events.mock.calls[0]!.slice(0, 3)).toEqual(["session-1", 0, false]);
    expect(runtime.events.mock.calls[1]!.slice(0, 3)).toEqual(["session-1", 8, true]);
    expect(reply.structuredContent!.status).toBe("completed");
    const fresh = await result(await handle(call("ask_manfrod", { message: "new" })));
    expect(String(fresh.structuredContent!.conversation_id)).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(runtime.events.mock.calls.at(-1)!.slice(0, 3)).toEqual(["session-1", 0, true]);
  });

  it("reads from the start when a different session now owns the address", async () => {
    runtime.tailIndex.mockImplementationOnce(async () => ({ sessionId: "old-session", index: 7 }));
    await handle(call("ask_manfrod", { message: "again", conversation_id: "conv-3" }));
    expect(runtime.events.mock.calls.at(-1)!.slice(0, 3)).toEqual(["session-1", 0, true]);
  });

  it("refuses a person without a DM channel and sends nothing", async () => {
    state.users.set("a", user("a", { slackDmChannelId: null }));
    const reply = await result(await handle(call("ask_manfrod", { message: "hi" })));
    expect(reply.isError).toBe(true);
    expect(reply.content[0]!.text).toContain("Slack");
    expect(runtime.send).not.toHaveBeenCalled();
    expect(state.rows).toMatchObject([{ tool: "ask_manfrod", outcome: "refused", userId: "a" }]);
  });

  it("rejects invalid conversation ids and sends nothing", async () => {
    for (const bad of ["../x", "a b", "x".repeat(65), "", "a:b"]) {
      const reply = await result(await handle(call("ask_manfrod", { message: "hi", conversation_id: bad })));
      expect(reply.isError).toBe(true);
    }
    expect(runtime.send).not.toHaveBeenCalled();
    expect(state.rows.every((entry) => entry.outcome === "invalid_input")).toBe(true);
  });

  it("reports working when the conversation has no turn yet", async () => {
    runtime.tailIndex.mockImplementationOnce(async () => ({ sessionId: "session-1", index: 0 }));
    runtime.events.mockImplementationOnce(async () => (async function* () {})());
    const reply = await result(await handle(call("get_manfrod_reply", { conversation_id: "conv-5" })));
    expect(reply.structuredContent).toEqual({ conversation_id: "conv-5", status: "working", reply: "" });
    expect(runtime.events).toHaveBeenCalledTimes(1);
  });

  it("returns an error result when the turn cannot be started", async () => {
    runtime.send.mockRejectedValueOnce(new Error("boom with secret text"));
    const reply = await result(await handle(call("ask_manfrod", { message: "hi" })));
    expect(reply.isError).toBe(true);
    expect(reply.content[0]!.text).not.toContain("secret");
    expect(state.rows).toMatchObject([{ outcome: "failed" }]);
  });
});

describe("assistant MCP rate limiting", () => {
  it("refuses without sending once the per-minute limit is reached", async () => {
    state.recent = 10;
    const reply = await result(await handle(call("ask_manfrod", { message: "hi" })));
    expect(reply.isError).toBe(true);
    expect(reply.content[0]!.text).toMatch(/rate limit/i);
    expect(runtime.send).not.toHaveBeenCalled();
    expect(state.rows).toMatchObject([{ tokenId: "token-a", tool: "ask_manfrod", outcome: "rate_limited" }]);
  });

  it("limits get_manfrod_reply separately and more generously", async () => {
    state.recent = 59;
    runtime.tailIndex.mockImplementationOnce(async () => ({ sessionId: "session-1", index: 2 }));
    const allowed = await result(await handle(call("get_manfrod_reply", { conversation_id: "conv-1" })));
    expect(allowed.isError).toBeUndefined();
    state.recent = 60;
    const limited = await result(await handle(call("get_manfrod_reply", { conversation_id: "conv-1" })));
    expect(limited.isError).toBe(true);
  });

  it("proceeds under the limit and audits without any message content", async () => {
    state.recent = 9;
    await result(await handle(call("ask_manfrod", { message: "my private question", conversation_id: "conv-9" })));
    expect(runtime.send).toHaveBeenCalledTimes(1);
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({ tokenId: "token-a", userId: "a", tool: "ask_manfrod", outcome: "ok", conversationId: "conv-9" });
    expect(typeof state.rows[0]!.durationMs).toBe("number");
    expect(JSON.stringify(state.rows)).not.toMatch(/private question|Hello from Manfrod/);
  });
});

describe("assistant MCP replies that take long", () => {
  it("returns working with a hint, then fetches the reply with get_manfrod_reply", async () => {
    runtime.events.mockImplementationOnce(async () =>
      (async function* () {
        yield { type: "turn.started" };
        await new Promise(() => undefined);
      })(),
    );
    const working = await result(await handle(call("ask_manfrod", { message: "slow", conversation_id: "conv-4" }), 30));
    expect(working.structuredContent).toMatchObject({ conversation_id: "conv-4", status: "working" });
    expect(working.content[0]!.text).toContain("get_manfrod_reply");
    expect(state.rows).toMatchObject([{ outcome: "working" }]);

    state.rows = [];
    runtime.tailIndex.mockImplementationOnce(async () => ({ sessionId: "session-1", index: 1 }));
    runtime.events.mockImplementationOnce(async () =>
      (async function* () {
        yield { type: "turn.started" };
      })(),
    );
    const fetched = await result(await handle(call("get_manfrod_reply", { conversation_id: "conv-4" })));
    expect(fetched.structuredContent).toEqual({ conversation_id: "conv-4", status: "completed", reply: "Hello from Manfrod" });
    expect(runtime.events.mock.calls.at(-1)!.slice(1, 3)).toEqual([0, true]);
    expect(state.rows).toMatchObject([{ tool: "get_manfrod_reply", outcome: "ok" }]);
  });
});

const eventsOf =
  (...events: { type: string; data?: Record<string, unknown> }[]) =>
  async () =>
    (async function* () {
      for (const event of events) yield event;
    })();

describe("assistant MCP rate limit reservation", () => {
  const slowSend = () =>
    runtime.send.mockImplementation(async (address: string, message: string, auth: unknown, context: string[]) => {
      sends.push({ address, message, auth: auth as Record<string, unknown>, context });
      await new Promise((resolve) => setTimeout(resolve, 30));
      return "session-1";
    });
  const restoreSend = () =>
    runtime.send.mockImplementation(async (address: string, message: string, auth: unknown, context: string[]) => {
      sends.push({ address, message, auth: auth as Record<string, unknown>, context });
      return "session-1";
    });

  it("never lets more than the limit through when calls arrive at the same moment", async () => {
    slowSend();
    const replies = await Promise.all(
      Array.from({ length: 25 }, (_, index) => handle(call("ask_manfrod", { message: `hi ${index}` })).then(result)),
    );
    restoreSend();
    expect(runtime.send.mock.calls.length).toBeLessThanOrEqual(10);
    expect(replies.filter((reply) => !reply.isError)).toHaveLength(runtime.send.mock.calls.length);
    expect(state.rows).toHaveLength(25);
    expect(state.rows.some((row) => row.outcome === "pending")).toBe(false);
  });

  it("lets exactly the limit through when calls overlap one after another", async () => {
    slowSend();
    const pending: Promise<unknown>[] = [];
    for (let index = 0; index < 15; index += 1) {
      pending.push(handle(call("ask_manfrod", { message: `hi ${index}` })).then(result));
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    await Promise.all(pending);
    restoreSend();
    expect(runtime.send).toHaveBeenCalledTimes(10);
    expect(state.rows.filter((row) => row.outcome === "rate_limited")).toHaveLength(5);
    expect(state.rows.filter((row) => row.outcome === "ok")).toHaveLength(10);
  });

  it("reserves a pending row before sending and finishes the same row", async () => {
    runtime.send.mockImplementationOnce(async () => {
      expect(state.rows).toMatchObject([{ outcome: "pending", tool: "ask_manfrod" }]);
      return "session-1";
    });
    await result(await handle(call("ask_manfrod", { message: "hi", conversation_id: "conv-6" })));
    expect(state.rows).toHaveLength(1);
    expect(state.rows[0]).toMatchObject({ outcome: "ok", conversationId: "conv-6" });
  });
});

describe("assistant MCP turn states", () => {
  it("keeps reading while a turn waits on tasks", async () => {
    runtime.events.mockImplementationOnce(async () => (async function* () {})());
    runtime.events.mockImplementationOnce(
      eventsOf(
        { type: "turn.started" },
        { type: "message.completed", data: { message: "working", finishReason: "tool-calls" } },
        { type: "turn.waiting", data: { on: "tasks" } },
        { type: "step.started" },
        { type: "message.completed", data: { message: "All done", finishReason: "stop" } },
        { type: "turn.completed" },
      ),
    );
    runtime.tailIndex.mockImplementationOnce(async () => ({ sessionId: "session-1", index: 0 }));
    const reply = await result(await handle(call("ask_manfrod", { message: "go", conversation_id: "conv-7" })));
    expect(reply.structuredContent).toEqual({ conversation_id: "conv-7", status: "completed", reply: "All done" });
  });

  it("returns input_required when a turn waits on a person", async () => {
    runtime.events.mockImplementationOnce(
      eventsOf(
        { type: "turn.started", data: { turnId: "t1" } },
        { type: "message.completed", data: { message: "Which calendar?", finishReason: "stop" } },
        { type: "turn.waiting", data: { on: "input", turnId: "t1" } },
      ),
    );
    const reply = await result(await handle(call("ask_manfrod", { message: "book it", conversation_id: "conv-8" })));
    expect(reply.structuredContent).toEqual({ conversation_id: "conv-8", status: "input_required", reply: "Which calendar?" });
    expect(runtime.cancel).toHaveBeenCalledWith("session-1", "t1");
    expect(reply.content[0]!.text).toContain("Which calendar?");
    expect(reply.content[0]!.text).toContain("Slack DM");
    expect(runtime.cancel).toHaveBeenCalledWith("session-1", "t1");
    expect(reply.content[0]!.text).toContain("conversation_id: conv-8");
    expect(state.rows).toMatchObject([{ outcome: "input_required" }]);
  });

  it("puts the conversation id in the text of every reply", async () => {
    const reply = await result(await handle(call("ask_manfrod", { message: "hi", conversation_id: "conv-10" })));
    expect(reply.content[0]!.text).toBe("Hello from Manfrod\n\nconversation_id: conv-10");
  });

  it("refuses to send while the previous message of the conversation is still being worked on", async () => {
    runtime.tailIndex.mockImplementationOnce(async () => ({ sessionId: "session-1", index: 3 }));
    runtime.events.mockImplementationOnce(eventsOf({ type: "turn.started" }, { type: "step.started" }));
    const reply = await result(await handle(call("ask_manfrod", { message: "again", conversation_id: "conv-11" })));
    expect(reply.isError).toBe(true);
    expect(reply.content[0]!.text).toContain("get_manfrod_reply");
    expect(runtime.send).not.toHaveBeenCalled();
    expect(state.rows).toMatchObject([{ outcome: "busy", conversationId: "conv-11" }]);
  });

  it("cancels a turn parked on a person, and the next ask is not busy", async () => {
    runtime.events.mockImplementationOnce(
      eventsOf({ type: "turn.started", data: { turnId: "t1" } }, { type: "turn.waiting", data: { on: "input", turnId: "t1" } }),
    );
    const parked = await result(await handle(call("ask_manfrod", { message: "sign me in", conversation_id: "conv-14" })));
    expect(parked.structuredContent).toMatchObject({ status: "input_required" });
    expect(runtime.cancel).toHaveBeenCalledTimes(1);
    runtime.tailIndex.mockImplementationOnce(async () => ({ sessionId: "session-1", index: 5 }));
    runtime.events.mockImplementationOnce(
      eventsOf(
        { type: "turn.started", data: { turnId: "t1" } },
        { type: "turn.waiting", data: { on: "input", turnId: "t1" } },
        { type: "turn.cancelled" },
      ),
    );
    const next = await result(await handle(call("ask_manfrod", { message: "ok, something else", conversation_id: "conv-14" })));
    expect(next.isError).toBeUndefined();
    expect(runtime.send).toHaveBeenCalledTimes(2);
  });

  it("cancels a parked turn found by get_manfrod_reply too", async () => {
    runtime.tailIndex.mockImplementationOnce(async () => ({ sessionId: "session-1", index: 1 }));
    runtime.events.mockImplementationOnce(eventsOf({ type: "turn.started" }));
    runtime.events.mockImplementationOnce(
      eventsOf({ type: "turn.started", data: { turnId: "t1" } }, { type: "turn.waiting", data: { on: "input", turnId: "t1" } }),
    );
    const reply = await result(await handle(call("get_manfrod_reply", { conversation_id: "conv-15" })));
    expect(reply.structuredContent).toMatchObject({ status: "input_required" });
    expect(runtime.cancel).toHaveBeenCalledWith("session-1", "t1");
  });

  it("does not cancel for a stale wait of an older turn", async () => {
    runtime.events.mockImplementationOnce(
      eventsOf(
        { type: "turn.started", data: { turnId: "t2" } },
        { type: "turn.waiting", data: { on: "input", turnId: "t1" } },
        { type: "message.completed", data: { message: "Fine", finishReason: "stop" } },
        { type: "turn.completed", data: { turnId: "t2" } },
      ),
    );
    const reply = await result(await handle(call("ask_manfrod", { message: "go", conversation_id: "conv-18" })));
    expect(reply.structuredContent).toMatchObject({ status: "completed", reply: "Fine" });
    expect(runtime.cancel).not.toHaveBeenCalled();
  });

  it("returns an ended turn from history without following or cancelling", async () => {
    runtime.tailIndex.mockImplementationOnce(async () => ({ sessionId: "session-1", index: 9 }));
    runtime.events.mockImplementationOnce(
      eventsOf(
        { type: "turn.started", data: { turnId: "t1" } },
        { type: "turn.waiting", data: { on: "input", turnId: "t1" } },
        { type: "message.completed", data: { message: "Which one?", finishReason: "stop" } },
        { type: "turn.cancelled", data: { turnId: "t1" } },
      ),
    );
    const reply = await result(await handle(call("get_manfrod_reply", { conversation_id: "conv-19" })));
    expect(reply.structuredContent).toEqual({ conversation_id: "conv-19", status: "input_required", reply: "Which one?" });
    expect(runtime.events).toHaveBeenCalledTimes(1);
    expect(runtime.cancel).not.toHaveBeenCalled();
  });

  it("returns a completed turn from history without following", async () => {
    runtime.tailIndex.mockImplementationOnce(async () => ({ sessionId: "session-1", index: 9 }));
    const reply = await result(await handle(call("get_manfrod_reply", { conversation_id: "conv-20" })));
    expect(reply.structuredContent).toEqual({ conversation_id: "conv-20", status: "completed", reply: "Hello from Manfrod" });
    expect(runtime.events).toHaveBeenCalledTimes(1);
    expect(runtime.cancel).not.toHaveBeenCalled();
  });

  it("does not cancel a turn that waits on its own tasks", async () => {
    runtime.events.mockImplementationOnce(
      eventsOf({ type: "turn.started" }, { type: "turn.waiting", data: { on: "tasks" } }, { type: "turn.completed" }),
    );
    await result(await handle(call("ask_manfrod", { message: "go", conversation_id: "conv-16" })));
    expect(runtime.cancel).not.toHaveBeenCalled();
  });

  it("allows a follow-up when the previous turn finished", async () => {
    for (const events of [
      [{ type: "turn.started" }, { type: "turn.completed" }],
      [{ type: "turn.started" }, { type: "turn.failed" }],
      [{ type: "turn.started" }, { type: "turn.cancelled" }],
    ]) {
      runtime.tailIndex.mockImplementationOnce(async () => ({ sessionId: "session-1", index: 3 }));
      runtime.events.mockImplementationOnce(eventsOf(...events));
      const reply = await result(await handle(call("ask_manfrod", { message: "again", conversation_id: "conv-12" })));
      expect(reply.isError).toBeUndefined();
    }
    expect(runtime.send).toHaveBeenCalledTimes(3);
  });

  it("sends only one of two simultaneous messages to the same conversation", async () => {
    let inFlight = false;
    runtime.tailIndex.mockImplementation(async () => ({ sessionId: "session-1", index: 0 }));
    runtime.events.mockImplementation(async (_sessionId, _start, follow) =>
      (async function* (): AsyncGenerator<{ type: string; data?: Record<string, unknown> }> {
        yield { type: "turn.started" };
        if (!follow && inFlight) return;
        yield { type: "message.completed", data: { message: "Hello from Manfrod", finishReason: "stop" } };
        yield { type: "turn.completed" };
      })(),
    );
    runtime.send.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight = true;
      return "session-1";
    });
    const replies = await Promise.all([
      handle(call("ask_manfrod", { message: "one", conversation_id: "conv-17" })).then(result),
      handle(call("ask_manfrod", { message: "two", conversation_id: "conv-17" })).then(result),
    ]);
    expect(runtime.send).toHaveBeenCalledTimes(1);
    expect(replies.filter((reply) => reply.isError)).toHaveLength(1);
    expect(state.rows.map((row) => row.outcome).sort()).toEqual(["busy", "ok"]);
    runtime.tailIndex.mockImplementation(async () => null);
  });

  it("keeps the conversation locked until the new turn has started", async () => {
    let turnStarted = false;
    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    runtime.tailIndex.mockImplementation(async () => ({ sessionId: "session-1", index: 0 }));
    runtime.events.mockImplementation(async (_sessionId, _start, follow) =>
      (async function* (): AsyncGenerator<{ type: string; data?: Record<string, unknown> }> {
        if (!follow) {
          yield { type: "turn.started" };
          if (!turnStarted) yield { type: "turn.completed" };
          return;
        }
        await delay(40);
        turnStarted = true;
        yield { type: "turn.started" };
        await delay(10);
        yield { type: "message.completed", data: { message: "Hello from Manfrod", finishReason: "stop" } };
        yield { type: "turn.completed" };
      })(),
    );
    const first = handle(call("ask_manfrod", { message: "one", conversation_id: "conv-21" })).then(result);
    await delay(5);
    const second = handle(call("ask_manfrod", { message: "two", conversation_id: "conv-21" })).then(result);
    const replies = await Promise.all([first, second]);
    expect(runtime.send).toHaveBeenCalledTimes(1);
    expect(replies[0]!.isError).toBeUndefined();
    expect(replies[1]!.isError).toBe(true);
    expect(state.rows.map((row) => row.outcome).sort()).toEqual(["busy", "ok"]);
    runtime.tailIndex.mockImplementation(async () => null);
  });

  it("releases the lock when no turn ever starts", async () => {
    runtime.events.mockImplementationOnce(async () => (async function* () {})());
    await result(await handle(call("ask_manfrod", { message: "one", conversation_id: "conv-22" }), 20));
    await result(await handle(call("ask_manfrod", { message: "two", conversation_id: "conv-22" })));
    expect(runtime.send).toHaveBeenCalledTimes(2);
  });

  it("never stores an invalid conversation id", async () => {
    await handle(call("ask_manfrod", { message: "hi", conversation_id: "../secret id" }));
    await handle(call("get_manfrod_reply", { conversation_id: "x".repeat(200) }));
    expect(state.rows).toHaveLength(2);
    for (const row of state.rows) expect(row).toMatchObject({ outcome: "invalid_input", conversationId: null });
  });

  it("reads the stream of the session that send returned", async () => {
    runtime.send.mockImplementationOnce(async () => "session-new");
    await handle(call("ask_manfrod", { message: "hi", conversation_id: "conv-13" }));
    expect(runtime.events.mock.calls.at(-1)!.slice(0, 3)).toEqual(["session-new", 0, true]);
  });
});

describe("assistant MCP tool schemas", () => {
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const request = new Request("https://manfrod.test/eve/v1/assistant/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${TOKEN_A}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return (await handle(request)).json() as Promise<{
      result: { tools?: { name: string; outputSchema?: { properties: Record<string, unknown> } }[] };
    }>;
  };

  it("declares the output of both tools", async () => {
    const { result: listed } = await rpc("tools/list");
    expect(listed.tools!.map((tool) => tool.name).sort()).toEqual(["ask_manfrod", "get_manfrod_reply"]);
    for (const tool of listed.tools!)
      expect(Object.keys(tool.outputSchema!.properties).sort()).toEqual(["conversation_id", "reply", "status"]);
  });

  it("returns error results without structured content", async () => {
    const reply = await result(await handle(call("ask_manfrod", { message: "hi", conversation_id: "a b" })));
    expect(reply.isError).toBe(true);
    expect(reply.structuredContent).toBeUndefined();
    expect(reply.content[0]!.text).toContain("conversation_id");
  });
});
