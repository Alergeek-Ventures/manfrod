import { z } from "zod";
import { AV_CLOUD } from "../mcp/index.ts";
import { callUserMcp } from "../mcp/tools.ts";

const RESULTS_LIMIT = 20;
const SESSION_ID = /\bses_[A-Za-z0-9_-]+/;

const statusSchema = z.object({
  status: z.string(),
  error: z.unknown().optional(),
  last_outcome: z.string().nullish(),
  session: z
    .object({
      title: z.string().nullish(),
      time: z.object({ updated: z.number().nullish(), busy: z.number().nullish(), idle: z.number().nullish() }).nullish(),
    })
    .nullish(),
});

const resultsSchema = z.object({
  messages: z.array(
    z.object({
      type: z.string(),
      content: z.unknown().optional(),
    }),
  ),
});

export interface SessionReading {
  status: string;
  idleAt: number;
  activeAt: number;
  title: string | null;
  outcome: string | null;
  error: string | null;
}

export type ReadResult = { ok: true; value: SessionReading } | { ok: false; reason: "access" | "tool" | "transport"; text: string };

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function parseStatus(text: string): SessionReading | null {
  const parsed = statusSchema.safeParse(parseJson(text));
  if (!parsed.success) return null;
  const { status, error, last_outcome: outcome, session } = parsed.data;
  const { idle, busy, updated } = session?.time ?? {};
  return {
    status,
    idleAt: idle ?? 0,
    activeAt: Math.max(idle ?? 0, busy ?? 0, updated ?? 0),
    title: session?.title ?? null,
    outcome: outcome ?? null,
    error: error == null ? null : typeof error === "string" ? error : JSON.stringify(error),
  };
}

export async function readStatus(userId: string, sessionId: string): Promise<ReadResult> {
  const result = await callUserMcp(userId, AV_CLOUD, "coordinator_session_status", { session_id: sessionId });
  if (!result.ok) return result;
  const value = parseStatus(result.text);
  return value ? { ok: true, value } : { ok: false, reason: "tool", text: "AV Cloud returned an unreadable session status." };
}

export function latestAnswer(text: string): string | null {
  const parsed = resultsSchema.safeParse(parseJson(text));
  if (!parsed.success) return null;
  for (const { type, content } of parsed.data.messages) {
    if (type !== "assistant" || !Array.isArray(content)) continue;
    const answer = content
      .flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : []))
      .join("\n\n")
      .trim();
    if (answer) return answer;
  }
  return null;
}

export async function readAnswer(userId: string, sessionId: string): Promise<string | null> {
  const args = { session_id: sessionId, limit: RESULTS_LIMIT };
  const result = await callUserMcp(userId, AV_CLOUD, "coordinator_session_results", args);
  return result.ok ? latestAnswer(result.text) : null;
}

export function sessionIdIn(text: string): string | null {
  const parsed = z.object({ session_id: z.string().regex(/^ses_/) }).safeParse(parseJson(text));
  return parsed.success ? parsed.data.session_id : (SESSION_ID.exec(text)?.[0] ?? null);
}
