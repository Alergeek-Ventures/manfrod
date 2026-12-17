import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import type { HandoffAuth, SessionEvent } from "../inngest/runtime.ts";
import { logger } from "../log.ts";
import { finishCall, rateLimited, recordCall, type CallOutcome } from "./audit.ts";
import { authenticateRequest, callerAuth, conversationAddress, validConversationId, type Caller } from "./caller.ts";
import { awaitReply, endedTurn, lastTurnStart, turnInFlight, type ReplyResult } from "./reply.ts";

const log = logger("AssistantMcp");

const REPLY_TIMEOUT_MS = 50_000;
const MAX_MESSAGE_CHARS = 16_000;

const ASSISTANT_CONTEXT =
  "[This message comes from the person's personal AI assistant over MCP, acting on their behalf. Your reply goes back to that assistant as plain text, not to Slack.]";

const INSTRUCTIONS =
  "Manfrod is the Alergeek Ventures team assistant. Use ask_manfrod to send Manfrod a message as the token owner; it behaves exactly like a Slack direct message from that person and sees only what they may see. Pass the returned conversation_id on follow-ups to keep context.";

export interface AssistantRuntime {
  tailIndex(address: string): Promise<{ sessionId: string; index: number } | null>;
  send(address: string, message: string, auth: HandoffAuth, context: string[]): Promise<string>;
  events(sessionId: string, startIndex: number, follow: boolean, signal: AbortSignal): Promise<AsyncIterable<SessionEvent>>;
  cancel(sessionId: string, turnId: string): Promise<void>;
}

export interface AssistantMcpDeps {
  runtime: AssistantRuntime;
  replyTimeoutMs?: number;
}

type ToolName = "ask_manfrod" | "get_manfrod_reply";
type Failure = ReturnType<typeof failure>;
type Finish = (outcome: CallOutcome, conversationId?: string | null) => Promise<void>;

const addressLocks = new Map<string, Promise<void>>();

async function acquireAddressLock(address: string): Promise<() => void> {
  const previous = addressLocks.get(address) ?? Promise.resolve();
  let unlock!: () => void;
  const held = new Promise<void>((resolve) => {
    unlock = resolve;
  });
  const tail = previous.then(() => held);
  addressLocks.set(address, tail);
  await previous;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    unlock();
    if (addressLocks.get(address) === tail) addressLocks.delete(address);
  };
}

const STATUSES = ["completed", "failed", "working", "input_required"] as const;

const OUTPUT_SCHEMA = {
  conversation_id: z.string(),
  status: z.enum(STATUSES),
  reply: z.string(),
};

const BAD_CONVERSATION_ID = "conversation_id must be 1 to 64 letters, digits, dashes or underscores.";

const unauthorized = () =>
  new Response(JSON.stringify({ error: "unauthorized" }), {
    status: 401,
    headers: { "content-type": "application/json", "www-authenticate": 'Bearer realm="manfrod"' },
  });

const failure = (text: string) => ({ isError: true as const, content: [{ type: "text" as const, text }] });

const STATUS_TEXT: Record<ReplyResult["status"], (conversationId: string, reply: string) => string> = {
  completed: (_id, reply) => reply,
  failed: (_id, reply) => (reply === "" ? "Manfrod could not finish this turn." : `${reply}\n\nManfrod could not finish this turn.`),
  working: (id) => `Manfrod is still working on it. Call get_manfrod_reply with conversation_id "${id}" to fetch the reply.`,
  input_required: (id, reply) =>
    `${reply === "" ? "" : `${reply}\n\n`}Manfrod needed a sign-in, approval or answer that only works in Slack, so this turn was stopped. Ask the person to do it in a Slack DM with Manfrod. The conversation can continue with a new ask_manfrod call using conversation_id "${id}".`,
};

function replyResult(conversationId: string, result: ReplyResult) {
  return {
    content: [
      { type: "text" as const, text: `${STATUS_TEXT[result.status](conversationId, result.reply)}\n\nconversation_id: ${conversationId}` },
    ],
    structuredContent: { conversation_id: conversationId, status: result.status, reply: result.reply },
  };
}

const outcomeOf = (result: ReplyResult): CallOutcome => (result.status === "completed" ? "ok" : result.status);

async function readReply(deps: AssistantMcpDeps, sessionId: string, startIndex: number, onTurnStarted?: () => void): Promise<ReplyResult> {
  const controller = new AbortController();
  try {
    const events = await deps.runtime.events(sessionId, startIndex, true, controller.signal);
    const result = await awaitReply(events, Date.now() + (deps.replyTimeoutMs ?? REPLY_TIMEOUT_MS), onTurnStarted);
    if (result.status === "input_required" && result.turnId) {
      await deps.runtime
        .cancel(sessionId, result.turnId)
        .catch((error: Error) => log.error(`AssistantMcp: could not cancel a parked turn: ${error.message}`));
    }
    return result;
  } finally {
    controller.abort();
  }
}

async function recordedEvents(deps: AssistantMcpDeps, sessionId: string): Promise<SessionEvent[]> {
  const controller = new AbortController();
  const all: SessionEvent[] = [];
  try {
    for await (const event of await deps.runtime.events(sessionId, 0, false, controller.signal)) all.push(event);
  } finally {
    controller.abort();
  }
  return all;
}

async function guarded(
  caller: Caller,
  tool: ToolName,
  conversationId: string | null,
  invalid: string | null,
  run: (finish: Finish) => Promise<Failure | ReturnType<typeof replyResult>>,
) {
  const started = Date.now();
  let reservedId: string | null = null;
  let finished = false;
  const finish: Finish = async (outcome, id = conversationId) => {
    finished = true;
    if (reservedId) await finishCall(reservedId, outcome, Date.now() - started, id);
    else
      await recordCall({
        tokenId: caller.tokenId,
        userId: caller.user.id,
        tool,
        outcome,
        conversationId: id,
        durationMs: Date.now() - started,
      });
  };
  try {
    if (invalid) {
      await finish("invalid_input");
      return failure(invalid);
    }
    reservedId = await recordCall({ tokenId: caller.tokenId, userId: caller.user.id, tool, outcome: "pending", conversationId });
    if (!reservedId) return failure("Manfrod could not handle this request. Try again later.");
    const limited = await rateLimited(caller.tokenId, tool);
    if (limited) {
      await finish("rate_limited");
      return failure(limited);
    }
    return await run(finish);
  } catch (error) {
    log.error(`AssistantMcp: ${tool} failed for user ${caller.user.id}: ${(error as Error).message}`);
    if (!finished) await finish("failed");
    return failure("Manfrod could not handle this request. Try again later.");
  }
}

function buildServer(caller: Caller, deps: AssistantMcpDeps): McpServer {
  const server = new McpServer({ name: "manfrod", version: "1.0.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "ask_manfrod",
    {
      description:
        'Send a message to Manfrod as the token owner, exactly like a Slack direct message from them, and get Manfrod\'s reply. Returns the reply and a conversation_id: pass it back on follow-ups so Manfrod keeps the context. If status is "working", call get_manfrod_reply with that conversation_id to fetch the reply. If status is "input_required", the person must act on something in Slack, or answer Manfrod\'s question by calling ask_manfrod again with the same conversation_id.',
      inputSchema: {
        message: z.string().min(1).max(MAX_MESSAGE_CHARS).describe("The message for Manfrod"),
        conversation_id: z.string().optional().describe("Conversation id from an earlier reply, to continue it"),
      },
      outputSchema: OUTPUT_SCHEMA,
    },
    async ({ message, conversation_id }) =>
      guarded(
        caller,
        "ask_manfrod",
        conversation_id !== undefined && validConversationId(conversation_id) ? conversation_id : null,
        conversation_id !== undefined && !validConversationId(conversation_id) ? BAD_CONVERSATION_ID : null,
        async (finish) => {
          const auth = await callerAuth(caller.user);
          if (!auth) {
            await finish("refused");
            return failure("Write to Manfrod in Slack once first, so it has a direct message channel with you, then try again.");
          }
          const conversationId = conversation_id ?? randomUUID();
          const address = conversationAddress(caller.user.id, conversationId);
          const release = await acquireAddressLock(address);
          let result: ReplyResult | null = null;
          try {
            const before = await deps.runtime.tailIndex(address);
            if (!before || !turnInFlight(await recordedEvents(deps, before.sessionId))) {
              const sessionId = await deps.runtime.send(address, message, auth, [ASSISTANT_CONTEXT]);
              result = await readReply(deps, sessionId, before && before.sessionId === sessionId ? before.index + 1 : 0, release);
            }
          } finally {
            release();
          }
          if (!result) {
            await finish("busy", conversationId);
            return failure("Manfrod is still working on the previous message in this conversation; call get_manfrod_reply first.");
          }
          await finish(outcomeOf(result), conversationId);
          return replyResult(conversationId, result);
        },
      ),
  );

  server.registerTool(
    "get_manfrod_reply",
    {
      description: 'Fetch Manfrod\'s latest reply in a conversation, for when ask_manfrod returned status "working".',
      inputSchema: { conversation_id: z.string().describe("The conversation_id returned by ask_manfrod") },
      outputSchema: OUTPUT_SCHEMA,
    },
    async ({ conversation_id }) =>
      guarded(
        caller,
        "get_manfrod_reply",
        validConversationId(conversation_id) ? conversation_id : null,
        validConversationId(conversation_id) ? null : BAD_CONVERSATION_ID,
        async (finish) => {
          const tail = await deps.runtime.tailIndex(conversationAddress(caller.user.id, conversation_id));
          if (!tail) {
            await finish("invalid_input");
            return failure("Unknown conversation_id.");
          }
          const recorded = await recordedEvents(deps, tail.sessionId);
          const turnStart = lastTurnStart(recorded);
          const result: ReplyResult =
            endedTurn(recorded) ??
            (turnStart < 0 ? { status: "working", reply: "", turnId: null } : await readReply(deps, tail.sessionId, turnStart));
          await finish(outcomeOf(result), conversation_id);
          return replyResult(conversation_id, result);
        },
      ),
  );

  return server;
}

export async function handleMcpRequest(request: Request, deps: AssistantMcpDeps): Promise<Response> {
  const caller = await authenticateRequest(request);
  if (!caller) return unauthorized();
  const server = buildServer(caller, deps);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  return transport.handleRequest(request);
}
