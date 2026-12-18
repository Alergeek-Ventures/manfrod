import { Cron } from "croner";
import { z } from "zod";
import type { JobProposal } from "../db/schema.ts";
import { frequencyError, MAX_RUNS_PER_DAY, maxRunsPerDay, validateCron } from "../memory/reminders.ts";
import { isValidTimezone, TIMEZONE } from "../time.ts";
import { clampInterval, MAX_CHECK_MINUTES, MAX_CHECKS, MIN_CHECK_MINUTES } from "./index.ts";

export const DRAFT_LIMITS = {
  title: 120,
  goal: 2000,
  success_criteria: 1000,
  instructions: 4000,
  person: 120,
  people: 50,
  channel: 120,
  name: 80,
  initial_records: 100,
} as const;

export const PROPOSAL_KINDS = ["recurring", "task"] as const;
export type ProposalKind = (typeof PROPOSAL_KINDS)[number];

const BLANK = "To pole nie może być puste";
const requiredText = (max: number) => z.string(BLANK).trim().min(1, BLANK).max(max, `Najwyżej ${max} znaków`);
const wholeNumber = (min: number, max: number, message: string) => z.number(message).int(message).min(min, message).max(max, message);
export const MAX_COST_USD = 100;
const COST = `Podaj kwotę w dolarach od 0.01 do ${MAX_COST_USD}, np. 1`;
const INSTANT = "Podaj datę ISO8601, np. 2026-02-04T14:00:00Z";
const instant = z.iso.datetime({ offset: true, error: INSTANT });

export function cronProblem(cron: string, timezone = TIMEZONE): string | null {
  if (cron.trim().split(/\s+/).length !== 5)
    return "Cron ma 5 pól: minuta, godzina, dzień miesiąca, miesiąc, dzień tygodnia, np. 0 9 * * 1";
  let schedule: Cron;
  try {
    schedule = new Cron(cron, { paused: true, timezone });
  } catch {
    return "Niepoprawne wyrażenie cron, przykład poprawnego: 0 9 * * 1 (poniedziałki o 9:00)";
  }
  if (!schedule.nextRun()) return "Ten cron nigdy się nie uruchomi";
  if (frequencyError(cron, timezone))
    return `Wychodzi do ${maxRunsPerDay(cron, timezone)} uruchomień dziennie, a może być najwyżej ${MAX_RUNS_PER_DAY}; przy różnych godzinach dla różnych osób ustaw jedno uruchomienie dziennie`;
  if (validateCron(cron)) return "Uruchomienia muszą być co najmniej godzinę od siebie";
  return null;
}

const recordSeed = z.object({
  record_key: z.string().trim().min(1).max(100),
  label: z.string().trim().max(200).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});

const common = {
  title: requiredText(DRAFT_LIMITS.title),
  goal: requiredText(DRAFT_LIMITS.goal),
  success_criteria: requiredText(DRAFT_LIMITS.success_criteria),
  instructions: requiredText(DRAFT_LIMITS.instructions),
  max_cost_usd: z.number(COST).min(0.01, COST).max(MAX_COST_USD, COST),
  target_people: z.array(requiredText(DRAFT_LIMITS.person)).max(DRAFT_LIMITS.people, `Najwyżej ${DRAFT_LIMITS.people} osób`),
  notify_channel: requiredText(DRAFT_LIMITS.channel).nullable(),
};

const recurringBase = z.object({
  ...common,
  name: z
    .string(BLANK)
    .trim()
    .regex(/^[a-z0-9][a-z0-9_-]*$/, "Tylko małe litery bez polskich znaków, cyfry, _ i -")
    .max(DRAFT_LIMITS.name, `Najwyżej ${DRAFT_LIMITS.name} znaków`),
  cron: z.string(BLANK).trim().min(1, BLANK),
  timezone: z.string(BLANK).trim().refine(isValidTimezone, "Nieznana strefa czasowa, przykład: Europe/Warsaw"),
  initial_records: z
    .array(recordSeed)
    .max(DRAFT_LIMITS.initial_records)
    .refine(
      (records) => new Set(records.map((record) => record.record_key)).size === records.length,
      "Klucze rekordów nie mogą się powtarzać",
    ),
});

const recurringDraft = recurringBase.superRefine((data, ctx) => {
  const tz = isValidTimezone(data.timezone) ? data.timezone : TIMEZONE;
  const message = cronProblem(data.cron, tz);
  if (message) ctx.addIssue({ code: "custom", path: ["cron"], message });
});

const INTERVAL = `Podaj liczbę minut od ${MIN_CHECK_MINUTES} do ${MAX_CHECK_MINUTES}`;
const CHECKS = `Podaj liczbę od 1 do ${MAX_CHECKS}`;

const taskDraft = z.object({
  ...common,
  check_every_minutes: z.number(INTERVAL).refine((minutes) => clampInterval(minutes) === minutes, INTERVAL),
  max_checks: wholeNumber(1, MAX_CHECKS, CHECKS).nullable(),
  first_check_at: instant.nullable(),
  deadline: instant.refine((value) => new Date(value).getTime() > Date.now(), "Termin musi być w przyszłości").nullable(),
  target_channel: requiredText(DRAFT_LIMITS.channel).nullable(),
  target_thread_ts: z
    .string()
    .trim()
    .regex(/^\d+\.\d+$/, "To nie jest thread_ts ze Slacka")
    .nullable(),
});

export type RecurringDraft = z.infer<typeof recurringDraft>;
export type TaskDraft = z.infer<typeof taskDraft>;
export type DraftChanges = Partial<RecurringDraft & TaskDraft>;
export type DraftErrors = Record<string, string>;

type Stored = Omit<JobProposal, "kind" | "draft">;
export type Proposal = (Stored & { kind: "recurring"; draft: RecurringDraft }) | (Stored & { kind: "task"; draft: TaskDraft });
export type TypedDraft =
  Pick<Extract<Proposal, { kind: "recurring" }>, "kind" | "draft"> | Pick<Extract<Proposal, { kind: "task" }>, "kind" | "draft">;

const SCHEMAS = { recurring: recurringDraft, task: taskDraft } as const;
const BASE_SCHEMAS = { recurring: recurringBase, task: taskDraft } as const;

const DEFAULTS: Record<ProposalKind, Record<string, unknown>> = {
  recurring: { max_cost_usd: 1, target_people: [], notify_channel: null, timezone: TIMEZONE, initial_records: [] },
  task: {
    max_cost_usd: 1,
    target_people: [],
    notify_channel: null,
    max_checks: null,
    first_check_at: null,
    deadline: null,
    target_channel: null,
    target_thread_ts: null,
  },
};

const given = (input: object) => Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));

function fieldErrors(error: z.ZodError): DraftErrors {
  const errors: DraftErrors = {};
  for (const issue of error.issues) errors[String(issue.path[0] ?? "draft")] ??= issue.message;
  return errors;
}

export function parseDraft(kind: ProposalKind, input: object): ({ ok: true } & TypedDraft) | { ok: false; errors: DraftErrors } {
  const parsed = SCHEMAS[kind].safeParse({ ...DEFAULTS[kind], ...given(input) });
  return parsed.success
    ? ({ ok: true, kind, draft: parsed.data } as { ok: true } & TypedDraft)
    : { ok: false, errors: fieldErrors(parsed.error) };
}

export function changeErrors(kind: ProposalKind, changes: object): DraftErrors {
  const parsed = BASE_SCHEMAS[kind].partial().safeParse(changes);
  const errors = parsed.success ? {} : fieldErrors(parsed.error);
  if (kind === "recurring" && !errors.cron) {
    const { cron, timezone } = changes as Partial<RecurringDraft>;
    if (typeof cron === "string") {
      const tz = typeof timezone === "string" && isValidTimezone(timezone) ? timezone : TIMEZONE;
      const message = cronProblem(cron, tz);
      if (message) errors.cron = message;
    }
  }
  return errors;
}

export const foreignFields = (kind: ProposalKind, changes: object) =>
  Object.keys(given(changes)).filter((field) => !(field in BASE_SCHEMAS[kind].shape));

const agreement = (draft: RecurringDraft | TaskDraft, results: string) =>
  [
    `Cost limit per run: $${draft.max_cost_usd.toFixed(2)}; the run is stopped once it is reached, so do the most important part first`,
    `People involved: ${draft.target_people.join(", ") || "only the owner"}`,
    `Where results go: ${draft.notify_channel ? `channel ${draft.notify_channel}, with post-slack-message` : results}`,
  ].join("\n");

export function recurringInstructions(draft: RecurringDraft): string {
  return `Goal: ${draft.goal}
A run went well when: ${draft.success_criteria}
${agreement(draft, "the owner's DM, as your final reply")}

${draft.instructions}`;
}

export function taskPlan(draft: TaskDraft): string {
  return `${draft.instructions}

${agreement(draft, "the task's thread")}`;
}

export const nextRun = (draft: RecurringDraft, from = new Date()): Date | null =>
  new Cron(draft.cron, { paused: true, timezone: draft.timezone }).nextRun(from);
