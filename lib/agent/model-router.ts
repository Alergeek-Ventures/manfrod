import { experimental_decide as decide, wrapLanguageModel, type ModelMessage } from "ai";
import { config } from "../config.ts";
import { AGENT_FALLBACK_MODEL, AGENT_MODEL, BRAIN_MODEL, openrouterProvider } from "../llm/index.ts";
import { KANEO_REPLY_KIND } from "../kaneo/reply-guard.ts";
import { singleToolResultBreakpoint } from "../llm/cache-breakpoints.ts";
import { logger } from "../log.ts";
import { TIME_NOTE_HEADER } from "./prompts.ts";
import { jevEnabled, jevModel } from "../llm/jev.ts";

const log = logger("ModelRouter");

export const CONTEXT_WINDOW_TOKENS = 272_000;
const BACKGROUND_CONTEXT_WINDOW_TOKENS = 160_000;
const TRANSCRIPT_MESSAGES = 6;
const MESSAGE_LIMIT = 1_200;

const ROUTES = {
  sonnet: {
    model: AGENT_MODEL,
    fallback: AGENT_FALLBACK_MODEL,
    criteria:
      "Default for almost everything: small talk, normal conversation, questions about the team, projects, clients or memory, summaries of a thread or channel, reminders, desks, notes, calendar, Linear, Kaneo and GitHub lookups or edits, drafting messages, checks of long-running tasks, setting up recurring jobs, and any task that takes a handful of tool calls, even when it touches clients, money or access.",
  },
  opus: {
    model: BRAIN_MODEL,
    fallback: AGENT_MODEL,
    criteria:
      "Only genuinely complex work that Sonnet would likely get wrong: a long multi-step task that chains many different tools and has to plan their order, a deep analysis or report combining many sources, debugging a non-obvious problem, writing or reviewing a long document, restructuring a large part of memory, or setting up a long-running task that coordinates several people over days.",
  },
} as const;

const DEFAULT_ROUTE: Route = "sonnet";

export type Route = keyof typeof ROUTES;

export const MAX_STEPS_PER_TURN = 40;
const STEP_WARNING_AT = 25;

const turns = new Map<string, { userMessages: number; route: Route; steps: number }>();

export class StepBudgetExceededError extends Error {
  constructor(sessionId: string) {
    super(`Turn in session ${sessionId} exceeded ${MAX_STEPS_PER_TURN} model steps and was stopped`);
    this.name = "StepBudgetExceededError";
  }
}

function text(message: ModelMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join(" ")
    .trim();
}

function transcript(messages: readonly ModelMessage[]): string {
  return messages
    .filter((message) => message.role === "user" || message.role === "assistant")
    .map((message) => ({ role: message.role, content: text(message) }))
    .filter((message) => message.content !== "" && !message.content.startsWith(TIME_NOTE_HEADER))
    .slice(-TRANSCRIPT_MESSAGES)
    .map((message) => `${message.role === "user" ? "User" : "Manfrod"}: ${message.content.slice(-MESSAGE_LIMIT)}`)
    .join("\n");
}

export async function chooseRoute(messages: readonly ModelMessage[]): Promise<Route> {
  if (!jevEnabled()) return DEFAULT_ROUTE;
  try {
    const result = await decide({
      model: jevModel(),
      state: { conversation: transcript(messages) },
      questions: {
        model: {
          type: "choice",
          instructions:
            "Which model should handle the assistant's next turn? Opus costs twice as much: pick it only when the turn is clearly that complex, and pick sonnet whenever in doubt.",
          criteria: Object.fromEntries(Object.entries(ROUTES).map(([key, route]) => [key, route.criteria])) as Record<Route, string>,
        },
      },
      maxRetries: 1,
      abortSignal: AbortSignal.timeout(5_000),
    });
    return result.answers.model.choice as Route;
  } catch (error) {
    log.warn(`ModelRouter: decision failed, using ${DEFAULT_ROUTE}: ${(error as Error).message}`);
    return DEFAULT_ROUTE;
  }
}

const ROUTED_KINDS = new Set(["slack", "rehearsal", KANEO_REPLY_KIND]);

export async function routeStep(sessionId: string, messages: readonly ModelMessage[], kind = "slack") {
  const userMessages = messages.filter((message) => message.role === "user").length;
  let current = turns.get(sessionId);
  if (!current || current.userMessages !== userMessages) {
    current = { userMessages, route: ROUTED_KINDS.has(kind) ? await chooseRoute(messages) : DEFAULT_ROUTE, steps: 0 };
    turns.set(sessionId, current);
    log.info(`ModelRouter: ${sessionId} → ${current.route}`);
  }
  current.steps += 1;
  if (current.steps > MAX_STEPS_PER_TURN) {
    log.error(`ModelRouter: ${sessionId} hit the ${MAX_STEPS_PER_TURN}-step limit on ${current.route}, stopping the turn`);
    throw new StepBudgetExceededError(sessionId);
  }
  if (current.steps === STEP_WARNING_AT)
    log.warn(`ModelRouter: ${sessionId} is at step ${STEP_WARNING_AT} of this turn on ${current.route}`);
  return {
    model: wrapLanguageModel({
      model: openrouterProvider().chat(ROUTES[current.route].model, {
        usage: { include: true },
        models: [ROUTES[current.route].fallback],
      }),
      middleware: singleToolResultBreakpoint,
    }),
    modelContextWindowTokens: ROUTED_KINDS.has(kind) ? CONTEXT_WINDOW_TOKENS : BACKGROUND_CONTEXT_WINDOW_TOKENS,
    modelOptions: { promptCache: { anthropic: {} } },
  };
}
