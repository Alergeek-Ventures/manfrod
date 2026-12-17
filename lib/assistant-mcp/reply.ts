export interface StreamEvent {
  type: string;
  data?: Record<string, unknown>;
}

export interface ReplyResult {
  status: "completed" | "failed" | "working" | "input_required";
  reply: string;
  turnId: string | null;
}

const TURN_FAILED = new Set(["turn.failed", "turn.cancelled", "session.failed"]);
const TURN_ENDED = new Set(["turn.completed", "turn.failed", "turn.cancelled", "session.failed"]);

export const lastTurnStart = (events: StreamEvent[]): number => events.map((event) => event.type).lastIndexOf("turn.started");

export function turnInFlight(events: StreamEvent[]): boolean {
  const start = lastTurnStart(events);
  return start >= 0 && !events.slice(start + 1).some((event) => TURN_ENDED.has(event.type));
}

const textOf = (event: StreamEvent) =>
  event.type === "message.completed" && event.data?.finishReason !== "tool-calls" && typeof event.data?.message === "string"
    ? event.data.message
    : null;

const turnIdOf = (event: StreamEvent) => (typeof event.data?.turnId === "string" ? event.data.turnId : null);

export function endedTurn(events: StreamEvent[]): ReplyResult | null {
  const start = lastTurnStart(events);
  if (start < 0) return null;
  const turnId = turnIdOf(events[start]!);
  let reply = "";
  let parked = false;
  for (const event of events.slice(start + 1)) {
    const text = textOf(event);
    if (text !== null) reply = text;
    else if (event.type === "turn.waiting" && event.data?.on !== "tasks") parked = true;
    else if (event.type === "turn.completed") return { status: "completed", reply, turnId };
    else if (event.type === "turn.cancelled") return { status: parked ? "input_required" : "failed", reply, turnId };
    else if (TURN_FAILED.has(event.type)) return { status: "failed", reply, turnId };
  }
  return null;
}

export async function awaitReply(events: AsyncIterable<StreamEvent>, deadline: number, onTurnStarted?: () => void): Promise<ReplyResult> {
  const iterator = events[Symbol.asyncIterator]();
  let reply = "";
  let started = false;
  let turnId: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"expired">((resolve) => {
    timer = setTimeout(() => resolve("expired"), Math.max(0, deadline - Date.now()));
  });
  try {
    for (;;) {
      const next = await Promise.race([iterator.next(), expired]);
      if (next === "expired" || next.done) return { status: "working", reply, turnId };
      const event = next.value;
      const text = textOf(event);
      if (event.type === "turn.started") {
        started = true;
        reply = "";
        turnId = turnIdOf(event);
        onTurnStarted?.();
      } else if (!started) {
        continue;
      } else if (text !== null) {
        reply = text;
      } else if (TURN_FAILED.has(event.type)) {
        return { status: "failed", reply, turnId };
      } else if (event.type === "turn.completed") {
        return { status: "completed", reply, turnId };
      } else if (event.type === "turn.waiting" && event.data?.on !== "tasks" && turnId !== null && turnIdOf(event) === turnId) {
        return { status: "input_required", reply, turnId };
      }
    }
  } finally {
    clearTimeout(timer);
    void Promise.resolve(iterator.return?.()).catch(() => undefined);
  }
}
