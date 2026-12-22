import { existsSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

const mocks = vi.hoisted(() => ({
  mcp: vi.fn(async () => [{ name: "gmail__send_email", providerId: "gmail", inputSchema: { type: "object" } }]),
  comment: vi.fn(async () => "commented"),
}));
vi.mock("../../lib/secrets.ts", () => ({
  runWithSecrets: (_use: unknown, input: unknown, run: (resolved: unknown) => Promise<unknown>) => run(input),
}));
vi.mock("../../lib/mcp/tools.ts", () => ({ listUserMcpTools: mocks.mcp, callUserMcpTool: async () => "sent" }));
vi.mock("../../lib/memory/access.ts", async (original) => ({ ...(await original<object>()), channelAudience: async () => "internal" }));
vi.mock("../../lib/linear/index.ts", async (original) => ({ ...(await original<object>()), getConnection: async () => null }));
vi.mock("../../lib/kaneo/scope.ts", async (original) => ({
  ...(await original<object>()),
  channelKaneoScope: async () => ({ kind: "project", projectId: "p1" }),
}));
vi.mock("../../lib/kaneo/calls.ts", async (original) => ({ ...(await original<object>()), commentTask: mocks.comment }));
vi.mock("../../lib/accounts.ts", async (original) => ({
  ...(await original<object>()),
  getUser: async () => ({ name: "Ann", email: "ann@example.com" }),
}));

const { KANEO_REPLY_KIND, KANEO_REPLY_TOOLS, isAnsweredTask } = await import("../../lib/kaneo/reply-guard.ts");
const { KANEO_TOOL_NAMES } = await import("../../lib/kaneo/scope.ts");
const { defineManfrodTool } = await import("../../agent/lib/define-tool.ts");
const { toolCtx } = await import("../../lib/agent/context.ts");

type Hook = { events: Record<string, (event: unknown, ctx: unknown) => unknown> };
type Executable = { execute: (input: unknown, ctx: unknown) => Promise<unknown> };

const ctx = (toolName = "x") => ({
  toolName,
  session: {
    id: "s1",
    auth: {
      current: { principalId: "u1", attributes: { userId: "u1", kind: KANEO_REPLY_KIND, channelId: "C1", kaneoTicket: "MAN-7" } },
      initiator: null,
    },
  },
  cancel: vi.fn(),
});

describe("a run that answers in Kaneo", () => {
  it("allows only tools that exist and none that reach Slack, MCP or people", () => {
    for (const name of KANEO_REPLY_TOOLS)
      expect((KANEO_TOOL_NAMES as readonly string[]).includes(name) || existsSync(`agent/tools/${name}.ts`), name).toBe(true);
    for (const name of ["send-dm", "post-slack-message", "read-slack-thread", "http-request", "create-note", "create-task", "show-card"])
      expect(KANEO_REPLY_TOOLS.has(name), name).toBe(false);
  });

  it("refuses other tools without running them", async () => {
    const execute = vi.fn(async () => "ran");
    const tool = defineManfrodTool({ description: "test", inputSchema: z.object({}), execute }) as unknown as Executable;
    expect(await tool.execute({}, ctx("send-dm"))).toContain("Not executed: send-dm");
    expect(execute).not.toHaveBeenCalled();
    expect(await tool.execute({}, ctx("search-notes"))).toBe("ran");
  });

  it("gets no MCP tools and can comment on other tasks only", async () => {
    const resolver = (await import("../../agent/tools/integrations.ts")).default as unknown as Hook;
    const tools = (await resolver.events["turn.started"]({}, ctx())) as Record<string, Executable>;
    expect(Object.keys(tools).sort()).toEqual([...KANEO_TOOL_NAMES].sort());
    expect(mocks.mcp).not.toHaveBeenCalled();
    expect(await tools["kaneo-comment-task"].execute({ identifier: "man-7", body: "x" }, {})).toContain("Not posted");
    expect(mocks.comment).not.toHaveBeenCalled();
    expect(await tools["kaneo-comment-task"].execute({ identifier: "MAN-8", body: "x" }, {})).toBe("commented");
  });

  it("recognises the answered task by its full or short number", () => {
    expect(isAnsweredTask("MAN-7", "7")).toBe(true);
    expect(isAnsweredTask("MAN-17", "7")).toBe(false);
    expect(isAnsweredTask(null, "MAN-7")).toBe(false);
  });

  it("cannot start self-modify", async () => {
    const { authorize } = await import("../../agent/lib/self-modify.ts");
    expect(await authorize(toolCtx(ctx()))).toContain("can't be started from Kaneo");
    const hook = (await import("../../agent/subagents/self-modify/hooks/rehearsal.ts")).default as unknown as Hook;
    const run = ctx();
    hook.events["turn.started"]({}, run);
    expect(run.cancel).toHaveBeenCalledOnce();
  });
});
