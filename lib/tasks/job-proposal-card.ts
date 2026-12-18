import { fromMarkdown } from "../slack/mrkdwn.ts";
import type { SlackBody } from "../slack/api.ts";
import { formatLocal, isValidIsoDate, zonedToUtc } from "../time.ts";
import { WORK_END_HOUR, WORK_START_HOUR } from "./index.ts";
import {
  changeErrors,
  DRAFT_LIMITS,
  nextRun,
  type DraftChanges,
  type DraftErrors,
  type Proposal,
  type ProposalKind,
  type RecurringDraft,
  type TaskDraft,
} from "./job-proposal-draft.ts";

export const JOB_PROPOSAL_CONFIRM_ACTION_ID = "job_proposal_confirm";
export const JOB_PROPOSAL_EDIT_ACTION_ID = "job_proposal_edit";
export const JOB_PROPOSAL_CANCEL_ACTION_ID = "job_proposal_cancel";

const FIELD = "input";
const BLOCK_PREFIX = "job_proposal_";
const SECTION_CHARS = 2900;
const HEADER_CHARS = 150;
const STEPS_CHARS = 1500;
const INPUT_CHARS = 3000;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const MENTION = /<@([A-Z0-9]+)(?:\|[^>]*)?>/g;
const SLACK_ID = /^[UW][A-Z0-9]{6,}$/;
const CHANNEL_ID = /^[CG][A-Z0-9]{6,}$/;

export function mentionedIds({ draft }: Pick<Proposal, "draft">): string[] {
  const mentioned = [...JSON.stringify(draft).matchAll(MENTION)].map((match) => match[1]);
  return [...new Set([...mentioned, ...draft.target_people.filter((person) => SLACK_ID.test(person))])];
}

type Names = ReadonlyMap<string, string>;

const withoutPings = (text: string, names: Names) =>
  text.replace(MENTION, (_, id: string) => names.get(id) ?? `@${id}`).replace(/<!([a-z]+)[^>]*>/gi, (_, name: string) => `@${name}`);

const section = (label: string, text: string) => ({
  type: "section",
  text: { type: "mrkdwn", text: `*${label}*\n${clip(text, SECTION_CHARS)}` },
});
const context = (text: string) => ({ type: "context", elements: [{ type: "mrkdwn", text: clip(text, SECTION_CHARS) }] });
const plain = (text: string) => ({ type: "plain_text", text });

const DAYS = ["niedziele", "poniedziałki", "wtorki", "środy", "czwartki", "piątki", "soboty"];
const NUMBERS = /^\d+(,\d+)*$/;

function weekdays(field: string): string | null {
  if (field === "*") return "codziennie";
  if (field === "1-5") return "w dni robocze";
  if (!NUMBERS.test(field)) return null;
  const days = field.split(",").map((day) => DAYS[Number(day) % 7]);
  return `w ${days.join(", ")}`;
}

export function describeCron(cron: string): string | null {
  const [minute, hour, day, month, weekday] = cron.trim().split(/\s+/);
  if (!/^\d+$/.test(minute) || !NUMBERS.test(hour) || month !== "*") return null;
  const when =
    day === "*"
      ? weekdays(weekday)
      : weekday === "*" && NUMBERS.test(day)
        ? `${day
            .split(",")
            .map((number) => `${number}.`)
            .join(", ")} dnia miesiąca`
        : null;
  const times = hour.split(",").map((value) => `${Number(value)}:${minute.padStart(2, "0")}`);
  return when ? `${when} o ${times.join(", ")}` : null;
}

function recurringSchedule(draft: RecurringDraft, pending: boolean): string {
  const described = describeCron(draft.cron);
  const next = pending ? nextRun(draft) : null;
  return [
    `${described ? `${described} (\`${draft.cron}\`, ${draft.timezone})` : `\`${draft.cron}\` (${draft.timezone})`}`,
    ...(next ? [`Najbliższy termin: ${formatLocal(next, draft.timezone)}`] : []),
  ].join("\n");
}

function interval(minutes: number): string {
  if (minutes % 1440 === 0) return minutes === 1440 ? "raz dziennie" : `co ${minutes / 1440} dni`;
  return minutes % 60 === 0 ? `co ${minutes / 60} h` : `co ${minutes} min`;
}

function taskSchedule(draft: TaskDraft): string {
  return [
    `Sprawdzam ${interval(draft.check_every_minutes)}, w dni robocze ${WORK_START_HOUR}:00-${WORK_END_HOUR}:00`,
    ...(draft.first_check_at ? [`Pierwsze sprawdzenie: ${formatLocal(new Date(draft.first_check_at))}`] : []),
  ].join("\n");
}

export const costLimit = (usd: number) => `Najwyżej $${usd.toFixed(2)} na jedno uruchomienie, potem je przerywam`;

function limits(proposal: Proposal): string {
  if (proposal.kind === "recurring") return costLimit(proposal.draft.max_cost_usd);
  const { max_checks, deadline, max_cost_usd } = proposal.draft;
  return [
    costLimit(max_cost_usd),
    ...(max_checks ? [`Najwyżej ${max_checks} sprawdzeń`] : []),
    ...(deadline ? [`Termin: ${formatLocal(new Date(deadline))}`] : []),
  ].join("\n");
}

const channelName = (channel: string) => (CHANNEL_ID.test(channel) ? `<#${channel}>` : channel);

function audience(proposal: Proposal, names: Names): string {
  const { target_people, notify_channel } = proposal.draft;
  const people = target_people.map((person) => names.get(person) ?? person).join(", ");
  const where = notify_channel ? channelName(notify_channel) : proposal.kind === "recurring" ? "wiadomość prywatna do Ciebie" : "ten wątek";
  const target =
    proposal.kind === "task" && proposal.draft.target_channel ? `\nWątek zadania: ${channelName(proposal.draft.target_channel)}` : "";
  return `${people ? `Osoby: ${people}` : "Osoby: nikt poza Tobą"}\nWyniki: ${where}${target}`;
}

const button = (actionId: string, text: string, value: string, style?: "primary" | "danger") => ({
  type: "button",
  action_id: actionId,
  text: plain(text),
  value,
  ...(style ? { style } : {}),
});

const KIND_LABEL: Record<ProposalKind, string> = {
  recurring: ":repeat: Cykliczny job",
  task: ":dart: Zadanie wielokrokowe",
};

export interface CardOptions {
  names?: Names;
  firstRunAt?: Date | null;
}

function statusNote(proposal: Proposal, firstRunAt: Date | null | undefined): string {
  if (proposal.status === "cancelled") return ":x: Anulowano";
  if (proposal.status === "created") {
    const first = firstRunAt
      ? `, pierwsze ${proposal.kind === "recurring" ? "uruchomienie" : "sprawdzenie"}: ${formatLocal(firstRunAt)}`
      : "";
    return `:white_check_mark: Utworzono${first}${proposal.createdEntityId ? ` (ID \`${proposal.createdEntityId}\`)` : ""}`;
  }
  return "Nic jeszcze nie działa. Popraw pola i kliknij Stwórz albo napisz mi w tym wątku, co zmienić. Tę propozycję możesz zobaczyć, zmienić i zatwierdzić tylko Ty.";
}

export const proposalText = (proposal: Proposal) => {
  const state = { pending: "Propozycja", created: "Utworzono", cancelled: "Anulowano" }[proposal.status] ?? "Propozycja";
  return `${state}: ${withoutPings(proposal.draft.title, new Map())}`;
};

export function proposalAnnouncement(proposal: Proposal, firstRunAt: Date | null, language: string, names: Names = new Map()): string {
  const title = withoutPings(proposal.draft.title, names);
  const recurring = proposal.kind === "recurring";
  if (language === "pl") {
    const schedule =
      proposal.kind === "recurring" ? (describeCron(proposal.draft.cron) ?? `\`${proposal.draft.cron}\``) : taskSchedule(proposal.draft);
    const first = firstRunAt ? `\n${recurring ? "Pierwsze uruchomienie" : "Pierwsze sprawdzenie"}: ${formatLocal(firstRunAt)}` : "";
    return `:white_check_mark: ${recurring ? "Ustawiono cykliczny job" : "Ustawiono zadanie"}: *${title}*\n${schedule}${first}`;
  }
  const first = firstRunAt ? `\nFirst ${recurring ? "run" : "check"}: ${formatLocal(firstRunAt)}` : "";
  const schedule =
    proposal.kind === "recurring"
      ? `Schedule: \`${proposal.draft.cron}\` (${proposal.draft.timezone})`
      : `Checked every ${proposal.draft.check_every_minutes} min on workdays`;
  return `:white_check_mark: ${recurring ? "Recurring job set up" : "Task set up"}: *${title}*\n${schedule}${first}`;
}

export function proposalBlocks(proposal: Proposal, { names = new Map(), firstRunAt }: CardOptions = {}): SlackBody[] {
  const { draft } = proposal;
  const pending = proposal.status === "pending";
  const shown = `${proposal.id}:${proposal.revision}`;
  const text = (value: string) => withoutPings(fromMarkdown(value), names);
  const seeds = proposal.kind === "recurring" ? proposal.draft.initial_records : [];
  const body = pending
    ? proposalInputs(proposal)
    : [
        section("Cel", text(draft.goal)),
        section(proposal.kind === "recurring" ? "Dobry przebieg, gdy" : "Gotowe, gdy", text(draft.success_criteria)),
        section("Harmonogram", proposal.kind === "recurring" ? recurringSchedule(proposal.draft, false) : taskSchedule(proposal.draft)),
        section("Budżet i limity", text(limits(proposal))),
        section("Kogo dotyczy i gdzie piszę", text(audience(proposal, names))),
        section("Co robię krok po kroku", clip(text(draft.instructions), STEPS_CHARS)),
      ];
  return [
    { type: "header", text: plain(clip(withoutPings(draft.title, names), HEADER_CHARS)) },
    context(KIND_LABEL[proposal.kind]),
    ...body,
    ...(pending ? [context(text(audience(proposal, names)))] : []),
    ...(seeds.length > 0
      ? [context(`Na start zapiszę ${seeds.length} rekordów: ${text(seeds.map((seed) => seed.label || seed.record_key).join(", "))}`)]
      : []),
    context(statusNote(proposal, firstRunAt)),
    ...(pending
      ? [
          {
            type: "actions",
            elements: [
              button(JOB_PROPOSAL_CONFIRM_ACTION_ID, "Stwórz", shown, "primary"),
              button(JOB_PROPOSAL_CANCEL_ACTION_ID, "Anuluj", shown, "danger"),
            ],
          },
        ]
      : []),
  ];
}

type Field = keyof DraftChanges;

interface InputOptions {
  multiline?: boolean;
  optional?: boolean;
  hint?: string;
  max?: number;
}

const fieldPrefix = (revision: number) => `${BLOCK_PREFIX}${revision}_`;
const blockId = (revision: number, field: Field) => `${fieldPrefix(revision)}${field}`;

function input(revision: number, field: Field, label: string, value: string, options: InputOptions = {}): SlackBody {
  const { multiline, optional, hint, max } = options;
  if (value.length > INPUT_CHARS) return context(`*${label}*: tekst jest za długi na to pole, zmień go, pisząc do mnie w wątku.`);
  return {
    type: "input",
    block_id: blockId(revision, field),
    optional: optional ?? false,
    label: plain(label),
    ...(hint ? { hint: plain(hint) } : {}),
    element: {
      type: "plain_text_input",
      action_id: FIELD,
      ...(multiline ? { multiline: true } : {}),
      ...(max ? { max_length: Math.min(max, INPUT_CHARS) } : {}),
      ...(value ? { initial_value: value } : {}),
    },
  };
}

function scheduleInputs(proposal: Proposal): SlackBody[] {
  const { revision } = proposal;
  if (proposal.kind === "recurring") {
    const { cron, timezone, name } = proposal.draft;
    return [
      input(revision, "cron", "Harmonogram (cron)", cron, {
        hint: "Minuta, godzina, dzień miesiąca, miesiąc, dzień tygodnia. 0 9 * * 1 to poniedziałki o 9:00, 0 8 * * 1-5 to dni robocze o 8:00",
      }),
      context(recurringSchedule(proposal.draft, true)),
      input(revision, "timezone", "Strefa czasowa", timezone),
      input(revision, "name", "Nazwa techniczna", name, { max: DRAFT_LIMITS.name, hint: "Unikalna, np. raport_tygodniowy" }),
    ];
  }
  const { check_every_minutes, max_checks, deadline } = proposal.draft;
  return [
    input(revision, "check_every_minutes", "Co ile minut sprawdzać", String(check_every_minutes)),
    context(taskSchedule(proposal.draft)),
    input(revision, "max_checks", "Najwyżej ile sprawdzeń", max_checks === null ? "" : String(max_checks), { optional: true }),
    input(revision, "deadline", "Termin", deadline ? formatLocal(new Date(deadline)) : "", {
      optional: true,
      hint: "Czas warszawski, RRRR-MM-DD GG:MM, np. 2026-02-04 15:00",
    }),
  ];
}

export function proposalInputs(proposal: Proposal): SlackBody[] {
  const { draft, revision } = proposal;
  return [
    input(revision, "title", "Tytuł", draft.title, { max: DRAFT_LIMITS.title }),
    input(revision, "goal", "Cel", draft.goal, { multiline: true, max: DRAFT_LIMITS.goal }),
    input(revision, "success_criteria", proposal.kind === "recurring" ? "Dobry przebieg, gdy" : "Gotowe, gdy", draft.success_criteria, {
      multiline: true,
      max: DRAFT_LIMITS.success_criteria,
    }),
    ...scheduleInputs(proposal),
    input(revision, "max_cost_usd", "Limit kosztu jednego uruchomienia (USD)", String(draft.max_cost_usd), {
      hint: "Np. 1 albo 0.5. Gdy uruchomienie tyle wyda, przerywam je",
    }),
    input(revision, "target_people", "Kogo dotyczy", draft.target_people.join(", "), { optional: true, hint: "Osoby po przecinku" }),
    input(revision, "notify_channel", "Kanał na wyniki", draft.notify_channel ?? "", {
      optional: true,
      hint: "Nazwa albo ID kanału, w którym jesteś. Puste: wyniki zostają u Ciebie albo w wątku zadania",
    }),
    input(revision, "instructions", "Co robię krok po kroku", draft.instructions, { multiline: true, max: DRAFT_LIMITS.instructions }),
  ];
}

const LOCAL_TIME = /^(\d{4}-\d{2}-\d{2})[ T]([01]?\d|2[0-3]):([0-5]\d)$/;

function localInstant(value: string): string | null {
  const match = LOCAL_TIME.exec(value);
  return match && isValidIsoDate(match[1]) ? zonedToUtc(match[1], `${match[2]}:${match[3]}`).toISOString() : null;
}

const numeric = (value: string) => (value === "" ? NaN : Number(value));

const READERS: Partial<Record<Field, (value: string) => unknown>> = {
  check_every_minutes: numeric,
  max_cost_usd: (value) => numeric(value.replace(",", ".").replace("$", "").trim()),
  max_checks: (value) => (value === "" ? null : numeric(value)),
  deadline: (value) => (value === "" ? null : (localInstant(value) ?? "")),
  notify_channel: (value) => value || null,
  target_people: (value) =>
    value
      .split(",")
      .map((person) => person.trim())
      .filter(Boolean),
};

const FIELD_LABELS: Record<string, string> = {
  title: "Tytuł",
  goal: "Cel",
  success_criteria: "Kryterium",
  cron: "Harmonogram",
  timezone: "Strefa czasowa",
  name: "Nazwa techniczna",
  check_every_minutes: "Co ile minut",
  max_checks: "Liczba sprawdzeń",
  deadline: "Termin",
  max_cost_usd: "Limit kosztu",
  target_people: "Kogo dotyczy",
  notify_channel: "Kanał na wyniki",
  target_channel: "Kanał zadania",
  target_thread_ts: "Wątek zadania",
  instructions: "Kroki",
};

export const describeErrors = (errors: DraftErrors) =>
  Object.entries(errors)
    .map(([field, message]) => `${FIELD_LABELS[field] ?? field}: ${message}`)
    .join("; ");

const DEADLINE_FORMAT = "Podaj datę i godzinę jako RRRR-MM-DD GG:MM, np. 2026-02-04 15:00";

type Values = Record<string, Record<string, { value?: string | null }>>;

export function readProposalInputs(proposal: Proposal, values: Values): { changes: DraftChanges } | { errors: DraftErrors } {
  const shown = new Map(
    proposalInputs(proposal).flatMap((block) =>
      block.type === "input" ? [[block.block_id as string, String(block.element?.initial_value ?? "")] as const] : [],
    ),
  );
  const typed = [...shown].flatMap(([id, initial]) => {
    const entry = values[id]?.[FIELD];
    if (!entry) return [];
    const value = String(entry.value ?? "").trim();
    return value === initial.trim() ? [] : [[id.slice(fieldPrefix(proposal.revision).length) as Field, value] as const];
  });
  const changes = Object.fromEntries(
    typed.map(([field, value]) => [field, READERS[field] ? READERS[field](value) : value]),
  ) as DraftChanges;
  const errors = changeErrors(proposal.kind, changes);
  if (changes.deadline === "") errors.deadline = DEADLINE_FORMAT;
  return Object.keys(errors).length > 0 ? { errors } : { changes };
}
