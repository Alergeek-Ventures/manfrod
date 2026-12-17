import { defineChannel, DELETE, GET, POST, type RouteHandlerArgs } from "eve/channels";
import { ASSISTANT_MCP_PATH } from "../../lib/assistant-mcp/constants.ts";
import { handleMcpRequest, type AssistantRuntime } from "../../lib/assistant-mcp/server.ts";
import type { SessionEvent } from "../../lib/inngest/runtime.ts";

function runtimeFor(args: RouteHandlerArgs): AssistantRuntime {
  return {
    tailIndex: async (address) => {
      const session = await args.resolveSession(address);
      return session ? { sessionId: session.id, index: await session.getStreamTailIndex() } : null;
    },
    send: async (address, message, auth, context) => (await args.from(address).send(message, { auth, context, turnPolicy: "queue" })).id,
    cancel: async (sessionId, turnId) => {
      await args.attachSession(sessionId).cancel({ turnId });
    },
    events: async (sessionId, startIndex, follow, signal) => {
      const reader = (await args.attachSession(sessionId).getEventStream({ startIndex, follow })).getReader();
      signal.addEventListener("abort", () => void reader.cancel().catch(() => undefined), { once: true });
      return (async function* (): AsyncGenerator<SessionEvent> {
        for (let next = await reader.read(); !next.done; next = await reader.read()) yield next.value as SessionEvent;
      })();
    },
  };
}

const run = (request: Request, args: RouteHandlerArgs) => handleMcpRequest(request, { runtime: runtimeFor(args) });

export default defineChannel({
  routes: [POST(ASSISTANT_MCP_PATH, run), GET(ASSISTANT_MCP_PATH, run), DELETE(ASSISTANT_MCP_PATH, run)],
});
