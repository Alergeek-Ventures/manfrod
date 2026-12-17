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
export const JOB_PROPOSAL_MODAL_CALLBACK_ID = "job_proposal_modal";

const FIELD = "input";
const BLOCK_PREFIX = "job_proposal_";
const SECTION_CHARS = 2900;
const HEADER_CHARS = 150;
const STEPS_CHARS = 1500;
const MODAL_INPUT_CHARS = 3000;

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

function limits(proposal: Proposal): string {
  if (proposal.kind === "recurring") return proposal.draft.budget_summary;
  const { max_checks, deadline, budget_summary } = proposal.draft;
  return [
    budget_summary,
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
  return "Nic jeszcze nie działa. Kliknij przycisk albo napisz mi w tym wątku, co zmienić. Tę propozycję możesz zobaczyć, zmienić i zatwierdzić tylko Ty.";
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
  return [
    { type: "header", text: plain(clip(withoutPings(draft.title, names), HEADER_CHARS)) },
    context(KIND_LABEL[proposal.kind]),
    section("Cel", text(draft.goal)),
    section(proposal.kind === "recurring" ? "Dobry przebieg, gdy" : "Gotowe, gdy", text(draft.success_criteria)),
    section("Harmonogram", proposal.kind === "recurring" ? recurringSchedule(proposal.draft, pending) : taskSchedule(proposal.draft)),
    section("Budżet i limity", text(limits(proposal))),
    section("Kogo dotyczy i gdzie piszę", text(audience(proposal, names))),
    section("Co robię krok po kroku", clip(text(draft.instructions), STEPS_CHARS)),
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
              button(JOB_PROPOSAL_EDIT_ACTION_ID, "Edytuj", shown),
              button(JOB_PROPOSAL_CANCEL_ACTION_ID, "Anuluj", shown, "danger"),
            ],
          },
        ]
      : []),
  ];
}

type ModalField = keyof DraftChanges;

interface InputOptions {
  multiline?: boolean;
  optional?: boolean;
  hint?: string;
  max?: number;
}

function input(field: ModalField, label: string, value: string, { multiline, optional, hint, max }: InputOptions = {}): SlackBody {
  if (value.length > MODAL_INPUT_CHARS) return context(`*${label}*: tekst jest za długi na to okno, zmień go, pisząc do mnie w wątku.`);
  return {
    type: "input",
    block_id: `${BLOCK_PREFIX}${field}`,
    optional: optional ?? false,
    label: plain(label),
    ...(hint ? { hint: plain(hint) } : {}),
    element: {
      type: "plain_text_input",
      action_id: FIELD,
      ...(multiline ? { multiline: true } : {}),
      ...(max ? { max_length: Math.min(max, MODAL_INPUT_CHARS) } : {}),
      ...(value ? { initial_value: value } : {}),
    },
  };
}

function scheduleInputs(proposal: Proposal): SlackBody[] {
  if (proposal.kind === "recurring") {
    const { cron, timezone, name } = proposal.draft;
    return [
      input("cron", "Harmonogram (cron)", cron, {
        hint: "Minuta, godzina, dzień miesiąca, miesiąc, dzień tygodnia. 0 9 * * 1 to poniedziałki o 9:00, 0 8 * * 1-5 to dni robocze o 8:00",
      }),
      input("timezone", "Strefa czasowa", timezone),
      input("name", "Nazwa techniczna", name, { max: DRAFT_LIMITS.name, hint: "Unikalna, np. raport_tygodniowy" }),
    ];
  }
  const { check_every_minutes, max_checks, deadline } = proposal.draft;
  return [
    input("check_every_minutes", "Co ile minut sprawdzać", String(check_every_minutes)),
    input("max_checks", "Najwyżej ile sprawdzeń", max_checks === null ? "" : String(max_checks), { optional: true }),
    input("deadline", "Termin", deadline ? formatLocal(new Date(deadline)) : "", {
      optional: true,
      hint: "Czas warszawski, RRRR-MM-DD GG:MM, np. 2026-02-04 15:00",
    }),
  ];
}

export function proposalModal(proposal: Proposal): SlackBody {
  const { draft } = proposal;
  return {
    type: "modal",
    callback_id: JOB_PROPOSAL_MODAL_CALLBACK_ID,
    private_metadata: JSON.stringify({
      proposalId: proposal.id,
      kind: proposal.kind,
      channelId: proposal.channelId,
      threadTs: proposal.threadTs,
    }),
    title: plain("Edytuj propozycję"),
    submit: plain("Zapisz"),
    close: plain("Wróć"),
    blocks: [
      input("title", "Tytuł", draft.title, { max: DRAFT_LIMITS.title }),
      input("goal", "Cel", draft.goal, { multiline: true, max: DRAFT_LIMITS.goal }),
      input("success_criteria", proposal.kind === "recurring" ? "Dobry przebieg, gdy" : "Gotowe, gdy", draft.success_criteria, {
        multiline: true,
        max: DRAFT_LIMITS.success_criteria,
      }),
      ...scheduleInputs(proposal),
      input("budget_summary", "Budżet i limity", draft.budget_summary, { multiline: true, max: DRAFT_LIMITS.budget_summary }),
      input("target_people", "Kogo dotyczy", draft.target_people.join(", "), { optional: true, hint: "Osoby po przecinku" }),
      input("notify_channel", "Kanał na wyniki", draft.notify_channel ?? "", {
        optional: true,
        hint: "Nazwa albo ID kanału, w którym jesteś. Puste: wyniki zostają u Ciebie albo w wątku zadania",
      }),
      input("instructions", "Co robię krok po kroku", draft.instructions, { multiline: true, max: DRAFT_LIMITS.instructions }),
    ],
  };
}

export interface ProposalSubmission {
  proposalId: string;
  changes: DraftChanges;
}

const LOCAL_TIME = /^(\d{4}-\d{2}-\d{2})[ T]([01]?\d|2[0-3]):([0-5]\d)$/;

function localInstant(value: string): string | null {
  const match = LOCAL_TIME.exec(value);
  return match && isValidIsoDate(match[1]) ? zonedToUtc(match[1], `${match[2]}:${match[3]}`).toISOString() : null;
}

const numeric = (value: string) => (value === "" ? NaN : Number(value));

const READERS: Partial<Record<ModalField, (value: string) => unknown>> = {
  check_every_minutes: numeric,
  max_checks: (value) => (value === "" ? null : numeric(value)),
  deadline: (value) => (value === "" ? null : (localInstant(value) ?? "")),
  notify_channel: (value) => value || null,
  target_people: (value) =>
    value
      .split(",")
      .map((person) => person.trim())
      .filter(Boolean),
};

const MODAL_FIELDS: ModalField[] = [
  "title",
  "goal",
  "success_criteria",
  "cron",
  "timezone",
  "name",
  "check_every_minutes",
  "max_checks",
  "deadline",
  "budget_summary",
  "target_people",
  "notify_channel",
  "instructions",
];

const DEADLINE_FORMAT = "Podaj datę i godzinę jako RRRR-MM-DD GG:MM, np. 2026-02-04 15:00";

function onlyEdited(payload: SlackBody, changes: DraftChanges): DraftChanges {
  const blocks: SlackBody[] = payload.view?.blocks ?? [];
  const values = payload.view?.state?.values ?? {};
  return Object.fromEntries(
    Object.entries(changes).filter(([field]) => {
      const blockId = `${BLOCK_PREFIX}${field}`;
      const shown = blocks.find((block) => block.block_id === blockId);
      return !shown || String(shown.element?.initial_value ?? "").trim() !== String(values[blockId]?.[FIELD]?.value ?? "").trim();
    }),
  );
}

export function readProposalSubmission(payload: SlackBody): { submission: ProposalSubmission } | { errors: DraftErrors } {
  let meta: { proposalId?: string; kind?: ProposalKind };
  try {
    meta = JSON.parse(payload.view?.private_metadata || "{}") as { proposalId?: string; kind?: ProposalKind };
  } catch {
    return { errors: { [`${BLOCK_PREFIX}title`]: "Nie udało się odczytać formularza, otwórz go jeszcze raz" } };
  }
  const { proposalId, kind } = meta;
  if (!proposalId || (kind !== "recurring" && kind !== "task"))
    return { errors: { [`${BLOCK_PREFIX}title`]: "Nie udało się odczytać formularza, otwórz go jeszcze raz" } };
  const values = payload.view?.state?.values ?? {};
  const changes = Object.fromEntries(
    MODAL_FIELDS.flatMap((field) => {
      const block = values[`${BLOCK_PREFIX}${field}`];
      if (!block) return [];
      const value = String(block[FIELD]?.value ?? "").trim();
      return [[field, READERS[field] ? READERS[field](value) : value]];
    }),
  ) as DraftChanges;
  const errors = changeErrors(kind, changes);
  if (changes.deadline === "") errors.deadline = DEADLINE_FORMAT;
  if (Object.keys(errors).length > 0)
    return { errors: Object.fromEntries(Object.entries(errors).map(([field, message]) => [`${BLOCK_PREFIX}${field}`, message])) };
  return { submission: { proposalId, changes: onlyEdited(payload, changes) } };
}
