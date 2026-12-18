import { readFileSync } from "node:fs";
import path from "node:path";
import type { BufferedMessage, Project } from "../db/schema.ts";
import { getUserBySlackId } from "../accounts.ts";
import { addAbsencesAccess, overlappingAbsences, upcomingAbsences, upsertAbsence } from "../absences.ts";
import { channelLanguage } from "../agent-settings.ts";
import { EVENTS, sendEvent, type AbsenceRecordedData } from "../inngest/client.ts";
import { broadcast } from "../events/index.ts";
import { generateText, system, user } from "../llm/index.ts";
import { decideAction, type MemoryAction } from "./action-decider.ts";
import { logger } from "../log.ts";
import { recordChatPresence } from "../office/chat-presence.ts";
import { refreshPlans } from "../office/plan.ts";
import type { StatedStatus } from "../office/presence-resolve.ts";
import { recordVisit } from "../office/presence-store.ts";
import { resolveVisitPeople } from "../office/visit-people.ts";
import { resolvePerson } from "../people.ts";
import { addReaction, post } from "../slack/api.ts";
import { addDays, isValidIsoDate, localToday, weekdayName, withWeekday } from "../time.ts";
import { embedQuery } from "../voyage.ts";
import { channelAudience, clientIdForProject, ensureMembership, getActiveMapping, isPrivate, privateLevel } from "./access.ts";
import { detect, ensureMapping } from "./channel-detector.ts";
import { createLink, createNode, deleteLinkAs, deleteNodeAs, escalateNoteAccess } from "./nodes.ts";
import { lastAssistantMessageBefore, lastSentDmBefore, newestPrior } from "./messages.ts";
import { listProjects } from "./projects.ts";
import {
  deleteConfirmation,
  getConfirmation,
  peek,
  putConfirmation,
  take,
  type ConfirmationPayload,
  type Flag,
  type PendingOp,
} from "./pending.ts";

const log = logger("Classifier");

type Lang = "pl" | "en";
type Result = Record<string, any>;

const LEVELS_BLOCK_ID = "memory_escalation_levels_block";
const LEVELS_ACTION_ID = "memory_escalation_levels";

function systemPrompt(): string {
  return readFileSync(path.join(process.cwd(), "lib", "prompts", "classifier.md"), "utf8");
}

interface Batch {
  channelId: string;
  kind: string;
  writeAccess: string[];
  projectId: string | null;
  projects: Project[];
  clientId: string | null;
  userIds: Map<string, string>;
  absences: Map<string, string[]>;
  repliesTo: Map<string, string>;
}

class ClassifierUnavailableError extends Error {}

export async function classifyBatch(
  messages: BufferedMessage[],
  channelId: string,
  channelName: string | null,
  threadTs: string | null = null,
) {
  const writeAccess = await ensureMapping(channelId, channelName);
  const mapping = await getActiveMapping(channelId);
  const userIds = await resolveAuthors(messages);
  if (mapping?.projectId) {
    for (const userId of new Set(userIds.values())) await ensureMembership(userId, mapping.projectId);
  }
  const projectId = mapping?.projectId ?? null;
  await doClassifyBatch(messages, {
    channelId,
    kind: resolveKind(channelId, channelName, writeAccess),
    writeAccess,
    projectId,
    projects: projectId ? await listProjects() : [],
    clientId: mapping?.clientId ?? (projectId ? await clientIdForProject(projectId) : null),
    userIds,
    absences: await recordedAbsences(userIds),
    repliesTo: await assistantMessagesRepliedTo(messages, channelId, threadTs),
  });
}

async function assistantMessagesRepliedTo(
  messages: BufferedMessage[],
  channelId: string,
  threadTs: string | null,
): Promise<Map<string, string>> {
  const dm = channelId.startsWith("D");
  if (!threadTs && !dm) return new Map();
  const entries = await Promise.all(
    messages.map(async (message) => {
      const sentAt = new Date(Number(message.ts) * 1000);
      if (Number.isNaN(sentAt.getTime())) return [message.ts, null] as const;
      const previous = threadTs
        ? newestPrior(
            await lastAssistantMessageBefore(`${channelId}:${threadTs}`, sentAt),
            dm ? await lastSentDmBefore(channelId, sentAt, { messageTs: threadTs }) : null,
          )
        : await latestDmBefore(channelId, sentAt);
      return [message.ts, previous?.content ?? null] as const;
    }),
  );
  return new Map(entries.filter((entry): entry is readonly [string, string] => entry[1] !== null));
}

const DM_CONTEXT_WINDOW_MS = 12 * 3_600_000;

async function latestDmBefore(channelId: string, sentAt: Date) {
  const since = new Date(sentAt.getTime() - DM_CONTEXT_WINDOW_MS);
  return newestPrior(
    await lastAssistantMessageBefore(`${channelId}:%`, sentAt, since),
    await lastSentDmBefore(channelId, sentAt, { since }),
  );
}

async function recordedAbsences(userIds: Map<string, string>): Promise<Map<string, string[]>> {
  const today = localToday();
  const entries = await Promise.all(
    [...new Set(userIds.values())].map(async (userId) => {
      const rows = await upcomingAbsences(userId, today);
      return [
        userId,
        rows.map(({ startDate, endDate }) =>
          startDate === endDate ? withWeekday(startDate) : `${withWeekday(startDate)}..${withWeekday(endDate)}`,
        ),
      ] as const;
    }),
  );
  return new Map(entries.filter(([, ranges]) => ranges.length > 0));
}

async function resolveAuthors(messages: BufferedMessage[]): Promise<Map<string, string>> {
  const slackIds = [...new Set(messages.map((message) => message.user).filter((id): id is string => Boolean(id)))];
  const users = await Promise.all(slackIds.map(async (slackId) => [slackId, (await getUserBySlackId(slackId))?.id] as const));
  return new Map(users.filter((entry): entry is readonly [string, string] => Boolean(entry[1])));
}

const authorId = (batch: Batch, message: BufferedMessage) => (message.user ? (batch.userIds.get(message.user) ?? null) : null);

function resolveKind(channelId: string, channelName: string | null, writeAccess: string[]): string {
  const detected = detect(channelId, channelName);
  if (detected) return detected.kind;
  return writeAccess.some((level) => level.startsWith("external/")) ? "project_external" : "company_channel";
}

const SETTLED_BY_JEV: ReadonlySet<MemoryAction> = new Set(["ignore", "flag_sensitive"]);

async function jevActions(messages: BufferedMessage[], kind: string, today: string, flagged: boolean[]) {
  return Promise.all(
    messages.map(async (message, index) => {
      if (flagged[index]) return null;
      const decision = await decideAction(
        {
          text: message.text ?? "",
          author: message.user_name ?? message.user ?? "unknown",
          channelKind: kind,
          channelType: CHANNEL_TYPES[kind] ?? "unknown",
          resolvedScope: RESOLVED_SCOPES[kind] ?? "none",
        },
        today,
      );
      return decision && SETTLED_BY_JEV.has(decision.action) ? decision.action : null;
    }),
  );
}

export function projectContext(projects: Pick<Project, "id" | "slug" | "name">[], projectId: string | null): string {
  const own = projects.find((project) => project.id === projectId);
  if (!own) return "";
  const others = projects.filter((project) => project.id !== own.id).map((project) => `"${project.slug}" (${project.name})`);
  return `This channel belongs to project "${own.slug}" (${own.name}). Other projects: ${others.join(", ") || "none"}.\n`;
}

export function noteProjectId(projects: Pick<Project, "id" | "slug" | "name">[], projectId: string | null, result: Result): string | null {
  if (!projectId || !("project" in result)) return projectId;
  const wanted = typeof result.project === "string" ? result.project.trim().toLowerCase() : "";
  if (wanted === "") return null;
  return projects.find((project) => project.slug.toLowerCase() === wanted || project.name.toLowerCase() === wanted)?.id ?? null;
}

async function llmResults(messages: BufferedMessage[], batch: Batch, today: string): Promise<Result[]> {
  if (messages.length === 0) return [];
  const formatted = messages.map((message, index) => `Message ${index}:\n${formatMessage(message, batch)}`).join("\n---\n");
  const userMessage =
    `Current date: ${today} (${weekdayName(today)}).\n` +
    projectContext(batch.projects, batch.projectId) +
    `Classify each of the following ${messages.length} message(s). ` +
    `Return a JSON array with exactly ${messages.length} objects in the same order.\n\n` +
    formatted;

  let raw: string;
  try {
    raw = (await generateText([system(systemPrompt()), user(userMessage)], { purpose: "classifier" })).text || "[]";
  } catch (error) {
    throw new ClassifierUnavailableError(`Classifier LLM error: ${(error as Error).message}`);
  }
  const parsed = parseBulkResponse(raw);
  if (!parsed.ok) throw new ClassifierUnavailableError(`Classifier bulk parse failed: ${parsed.error} / raw: ${raw.slice(0, 200)}`);
  if (parsed.results.length !== messages.length) {
    throw new ClassifierUnavailableError(`Classifier returned ${parsed.results.length} result(s) for ${messages.length} message(s)`);
  }
  return parsed.results;
}

async function doClassifyBatch(messages: BufferedMessage[], batch: Batch) {
  const { channelId, kind } = batch;
  const today = localToday();
  const flagged = await Promise.all(messages.map(async (message) => (await peek(channelId, message.ts)).flag !== null));
  const settled = await jevActions(messages, kind, today, flagged);
  const forLlm = messages.map((_, index) => index).filter((index) => settled[index] === null);
  const llm = await llmResults(
    forLlm.map((index) => messages[index]),
    batch,
    today,
  );
  if (forLlm.length > 0) log.info(`Classifier [${channelId}] ${messages.length - forLlm.length}/${messages.length} settled by Jev`);

  for (const [index, message] of messages.entries()) {
    const pending = await take(channelId, message.ts);
    const jevAction = settled[index];
    const decided: Result = jevAction ? { action: jevAction, reasoning: "decided by Jev" } : llm[forLlm.indexOf(index)];
    const [action, result] = applyPendingFlag(pending.flag, decided);
    const agentFlagged = pending.flag ? " (agent-flagged)" : "";
    log.info(`Classifier [${channelId}] msg ${index}: ${action}${agentFlagged} — ${result.reasoning ?? ""}`);

    try {
      await dispatchAction(action, result, message, batch, messageWriteAccess(batch, message));
    } catch (error) {
      log.error(`Classifier ${action} failed: ${(error as Error).message}`);
    }
    await runOps(pending.ops);
  }
}

function messageWriteAccess(batch: Batch, message: BufferedMessage) {
  if (!batch.channelId.startsWith("D")) return batch.writeAccess;
  const userId = authorId(batch, message);
  return userId ? [privateLevel(userId)] : batch.writeAccess;
}

async function dispatchAction(action: string, result: Result, message: BufferedMessage, batch: Batch, writeAccess: string[]) {
  const { channelId } = batch;
  switch (action) {
    case "ignore":
      return;
    case "flag_sensitive":
      log.warn(`Classifier flag_sensitive: channel=${channelId} user=${message.user} ts=${message.ts}`);
      await broadcast("sensitive_content_detected", {
        source: "classifier",
        meta: { slack_channel_id: channelId, slack_user_id: message.user, ts: message.ts },
      });
      return;
    case "create_memory":
      return createMemory(result, message, batch, writeAccess);
    case "create_absence":
      return createAbsence(result, message, batch, writeAccess);
    case "create_visit":
      return createVisit(result, message, batch, writeAccess);
    case "set_presence":
      await recordStatedPresence(result, {
        channelId: batch.channelId,
        writeAccess,
        authorUserId: authorId(batch, message),
        ts: message.ts ?? null,
        text: message.text ?? "",
      });
      return;
    case "ask_human":
      return askHuman(result, message, batch, writeAccess);
    default:
      log.warn(`Classifier unknown action: ${action}`);
  }
}

async function createMemory(result: Result, message: BufferedMessage, batch: Batch, writeAccess: string[]) {
  const note = noteOrText(result, message);
  const userId = authorId(batch, message);
  if (!userId) {
    log.debug(`Classifier create_memory: skipping — user ${message.user} not in system`);
    return;
  }
  let embedding: number[];
  try {
    embedding = await embedQuery(note);
  } catch (error) {
    log.error(`Classifier embed error: ${(error as Error).message}`);
    return;
  }
  const targetAccess =
    result.flagged === true && Array.isArray(result.write_access) && result.write_access.length > 0
      ? (result.write_access as string[])
      : writeAccess;
  await createNode(userId, targetAccess, {
    content: note,
    embedding,
    projectId: noteProjectId(batch.projects, batch.projectId, result),
  });
}

export interface AbsenceSubject {
  userId: string | null;
  reported: boolean;
}

async function userIdOf(reference: string): Promise<string | null> {
  const match = await resolvePerson(reference, { adopt: false });
  return match.ok ? match.user.id : null;
}

export async function absenceSubject(
  result: Result,
  authorUserId: string | null,
  resolve: (reference: string) => Promise<string | null> = userIdOf,
): Promise<AbsenceSubject | null> {
  const named = Array.isArray(result.people)
    ? result.people.filter((name: unknown): name is string => typeof name === "string" && name.trim() !== "")
    : [];
  if (named.length === 0) return { userId: authorUserId, reported: false };
  if (named.length > 1) return null;
  const userId = await resolve(named[0].trim());
  if (!userId) return null;
  return { userId, reported: userId !== authorUserId };
}

async function createAbsence(result: Result, message: BufferedMessage, batch: Batch, messageAccess: string[]) {
  const fromDm = isPrivate(messageAccess);
  const writeAccess = fromDm ? ["internal"] : messageAccess;
  const subject = await absenceSubject(result, authorId(batch, message));
  if (!subject || !subject.userId) {
    log.debug(`Classifier create_absence: could not tell who is away in ${message.ts}, skipping`);
    return;
  }
  const { userId, reported } = subject;
  const { startDate, endDate } = absenceDates(result);
  const note = noteOrText(result, message);
  const kind = result.working === true ? "working_away" : "off";
  const overlapping = (await overlappingAbsences(userId, startDate, endDate)).length > 0;
  const replacing = overlapping && !reported && (result.flagged === true || result.replaces === true);
  if (overlapping && !replacing) {
    log.debug(`Classifier create_absence: already covered for ${userId}, skipping`);
    return;
  }

  const { absence: saved } = await upsertAbsence({
    userId,
    startDate,
    endDate,
    kind,
    details: note,
    access: writeAccess,
    source: "classifier",
  });

  const absence: AbsenceRecordedData = { userId, startDate, endDate, working: kind === "working_away", details: note };
  if (kind === "working_away") return;
  const proposal = reported ? null : escalationProposal(batch, saved.access, "absence");
  const asked =
    proposal !== null &&
    (await postEscalationQuestion(
      batch.channelId,
      message,
      { nodeId: null, absenceIds: [saved.id], content: note },
      proposal,
      saved.access,
      absence,
    ));
  if (asked || !replacing) await sendEvent(asked ? EVENTS.absenceAsked : EVENTS.absenceRecorded, absence);
}

export const absenceFreesDesks = (_result: Result) => true;

export type VisitDraft = { startsOn: string; endsOn: string; userIds: string[]; names: string[]; guests: number; note: string };

export const MAX_VISIT_NAMES = 20;

export function visitFromResult(result: Result, authorUserId: string | null, today: string, text: string): VisitDraft | null {
  const valid = (value: unknown) => (typeof value === "string" && isValidIsoDate(value) ? value : null);
  const startsOn = valid(result.start_date);
  if (!startsOn || startsOn < today) return null;
  const endsOn = valid(result.end_date) ?? startsOn;
  if (endsOn < startsOn) return null;
  const guests = Number.isInteger(result.guests) ? Math.min(Math.max(result.guests as number, 0), 100) : 0;
  const userIds = result.author_coming === true && authorUserId ? [authorUserId] : [];
  const names = Array.isArray(result.people)
    ? [
        ...new Set(
          result.people.flatMap((name: unknown) => (typeof name === "string" && name.trim() !== "" ? [name.trim().slice(0, 80)] : [])),
        ),
      ].slice(0, MAX_VISIT_NAMES)
    : [];
  if (guests === 0 && userIds.length === 0 && names.length === 0) return null;
  const note = typeof result.note === "string" && result.note.trim() !== "" ? result.note.trim().slice(0, 300) : text.slice(0, 300);
  return { startsOn, endsOn, userIds, names, guests, note };
}

export const teamChannel = (channelId: string, writeAccess: string[]) =>
  !channelId.startsWith("D") && writeAccess.length > 0 && writeAccess.every((level) => level === "internal");

async function createVisit(result: Result, message: BufferedMessage, batch: Batch, writeAccess: string[]) {
  await recordAnnouncedVisit(result, {
    channelId: batch.channelId,
    writeAccess,
    authorUserId: authorId(batch, message),
    ts: message.ts ?? null,
    text: message.text ?? "",
  });
}

export type VisitSource = { channelId: string; writeAccess: string[]; authorUserId: string | null; ts: string | null; text: string };

export async function recordAnnouncedVisit(result: Result, source: VisitSource, today = localToday()): Promise<boolean> {
  if (!teamChannel(source.channelId, source.writeAccess)) {
    log.debug(`Classifier create_visit: skipping outside team channels (${source.channelId})`);
    return false;
  }
  const draft = visitFromResult(result, source.authorUserId, today, source.text);
  if (!draft) {
    log.debug("Classifier create_visit: no usable dates or people, skipping");
    return false;
  }
  const named = await resolveVisitPeople(draft.names);
  const recorded = await recordVisit({
    startsOn: draft.startsOn,
    endsOn: draft.endsOn,
    userIds: [...new Set([...draft.userIds, ...named.userIds])],
    guests: draft.guests + named.guestNames.length,
    guestNames: named.guestNames,
    note: draft.note,
    createdBy: source.authorUserId,
  });
  if (!recorded.ok) {
    log.warn(`Classifier create_visit: not recorded: ${recorded.error}`);
    return false;
  }
  if (source.ts) await addReaction(source.channelId, source.ts, VISIT_REACTION);
  await refreshPlans(visitDates(recorded.visit.startsOn, recorded.visit.endsOn));
  return true;
}

export const VISIT_REACTION = "office";

export const PRESENCE_REACTIONS: Record<StatedStatus, string> = { office: "office", remote: "house", leave: "palm_tree" };

const STATED: ReadonlySet<string> = new Set(["office", "remote", "leave"]);

export type PresenceDraft = { status: StatedStatus; dates: string[] };

const isWeekday = (date: string) => ![0, 6].includes(new Date(`${date}T00:00:00Z`).getUTCDay());

export function presenceFromResult(result: Result, today: string): PresenceDraft | null {
  const valid = (value: unknown) => (typeof value === "string" && isValidIsoDate(value) ? value : null);
  if (typeof result.presence !== "string" || !STATED.has(result.presence)) return null;
  const startsOn = valid(result.start_date);
  if (!startsOn || startsOn < today) return null;
  const endsOn = valid(result.end_date) ?? startsOn;
  if (endsOn < startsOn) return null;
  const dates = visitDates(startsOn, endsOn).filter(isWeekday);
  return dates.length > 0 ? { status: result.presence as StatedStatus, dates } : null;
}

export async function recordStatedPresence(result: Result, source: VisitSource, today = localToday()): Promise<boolean> {
  if (!teamChannel(source.channelId, source.writeAccess)) {
    log.debug(`Classifier set_presence: skipping outside team channels (${source.channelId})`);
    return false;
  }
  if (!source.authorUserId) {
    log.debug("Classifier set_presence: author not in the system, skipping");
    return false;
  }
  const draft = presenceFromResult(result, today);
  if (!draft) {
    log.debug("Classifier set_presence: no usable status or dates, skipping");
    return false;
  }
  await recordChatPresence(source.authorUserId, draft.dates, draft.status, today);
  if (source.ts) await addReaction(source.channelId, source.ts, PRESENCE_REACTIONS[draft.status]);
  return true;
}

export function visitDates(from: string, to: string, max = 31): string[] {
  const dates: string[] = [];
  for (let date = from; date <= to && dates.length < max; date = addDays(date, 1)) dates.push(date);
  return dates;
}

async function askHuman(result: Result, message: BufferedMessage, batch: Batch, writeAccess: string[]) {
  const note = noteOrText(result, message);
  const proposal = escalationProposal(batch, writeAccess, "note");
  if (!proposal) {
    log.info(`Classifier ask_human skipped for ${batch.channelId}: no escalation target`);
    return;
  }
  const userId = authorId(batch, message);
  if (!userId) {
    log.debug(`Classifier ask_human: skipping — user ${message.user} not in system`);
    return;
  }
  try {
    const embedding = await embedQuery(note);
    const node = await createNode(userId, writeAccess, {
      content: note,
      embedding,
      projectId: noteProjectId(batch.projects, batch.projectId, result),
    });
    await postEscalationQuestion(batch.channelId, message, { nodeId: node.id, absenceIds: [], content: note }, proposal, writeAccess, null);
  } catch (error) {
    log.info(`Classifier ask_human skipped for ${batch.channelId}: ${(error as Error).message}`);
  }
}

export function applyPendingFlag(flag: Flag | null, result: Result): [string, Result] {
  const sanitized: Result = { ...result };
  delete sanitized.write_access;
  if (!flag) return [sanitized.action ?? "ignore", sanitized];
  const merged: Result = { ...sanitized, flagged: true };
  if (flag.content != null) merged.note = flag.content;
  if (flag.start_date != null) merged.start_date = flag.start_date;
  if (flag.end_date != null) merged.end_date = flag.end_date;
  if (flag.working != null) merged.working = flag.working;
  if (flag.write_access != null) merged.write_access = flag.write_access;
  return [flag.action, merged];
}

async function runOps(ops: PendingOp[]) {
  for (const op of ops) {
    try {
      await runOp(op);
    } catch (error) {
      log.error(`Classifier pending op ${op.op} failed: ${(error as Error).message}`);
    }
  }
}

async function runOp(op: PendingOp) {
  switch (op.op) {
    case "escalate":
      return escalateNoteAccess(op.node_id, op.level, op.readable_levels);
    case "delete":
      return deleteNodeAs({ userId: op.user_id, readableLevels: op.readable_levels ?? [] }, op.node_id);
    case "link":
      return createLink(op.user_id, op.a, op.b);
    case "unlink":
      return deleteLinkAs({ userId: op.user_id, readableLevels: op.readable_levels ?? [] }, op.a, op.b);
    default:
      log.warn(`Classifier: unknown pending op ${JSON.stringify(op)}`);
  }
}

function noteOrText(result: Result, message: BufferedMessage): string {
  return typeof result.note === "string" && result.note !== "" ? result.note : (message.text ?? "");
}

function absenceDates(result: Result) {
  const valid = (value: unknown) => (typeof value === "string" && isValidIsoDate(value) ? value : null);
  const startDate = valid(result.start_date) ?? localToday();
  const endDate = valid(result.end_date) ?? startDate;
  return { startDate, endDate };
}

interface Proposal {
  options: string[];
  preselected: string[];
}

function escalationProposal(batch: Batch, writeAccess: string[], purpose: "absence" | "note"): Proposal | null {
  const { kind } = batch;
  if (kind === "project_external") return null;
  if (isPrivate(writeAccess)) {
    return purpose === "absence"
      ? { options: ["internal", "external/all"], preselected: ["internal", "external/all"] }
      : { options: ["internal", "external/all"], preselected: ["internal"] };
  }
  if (purpose === "absence") {
    return writeAccess.includes("external/all") ? null : { options: ["external/all"], preselected: ["external/all"] };
  }
  if (kind === "priv_channel") return { options: ["external/all"], preselected: ["external/all"] };
  if (kind === "project_internal") {
    return batch.clientId ? { options: [`external/${batch.clientId}`], preselected: [`external/${batch.clientId}`] } : null;
  }
  return null;
}

function levelDescription(language: Lang, level: string): string {
  if (level === "internal") return language === "pl" ? "Cały zespół Manfrod — bez klientów" : "The whole Manfrod team — no clients";
  if (level === "external/all") {
    return language === "pl" ? "Zespół + wszyscy klienci (urlopy, nieobecności)" : "Team + all clients (vacations, absences)";
  }
  if (level.startsWith("external/")) {
    const client = level.slice("external/".length);
    return language === "pl" ? `Zespół + klient ${client}` : `Team + client ${client}`;
  }
  return level;
}

function currentLevelText(language: Lang, writeAccess: string[]): string {
  if (isPrivate(writeAccess)) return language === "pl" ? "tylko u Ciebie (`private`)" : "only visible to you (`private`)";
  return language === "pl" ? `na poziomie \`${writeAccess.join(", ")}\`` : `at the \`${writeAccess.join(", ")}\` level`;
}

function escalationPromptText(language: Lang, content: string, levelText: string, isAbsence: boolean): string {
  if (isAbsence) {
    return language === "pl"
      ? `Zapisałem nieobecność:\n> ${content}\nTeraz jest ${levelText}. Gdzie jeszcze ma trafić?`
      : `I saved an absence:\n> ${content}\nIt's currently ${levelText}. Where else should it go?`;
  }
  return language === "pl"
    ? `Zapisałem notatkę:\n> ${content}\nTeraz jest ${levelText}. Gdzie jeszcze ma trafić?`
    : `I saved a note:\n> ${content}\nIt's currently ${levelText}. Where else should it go?`;
}

function checkboxOption(level: string, language: Lang) {
  return {
    text: { type: "mrkdwn", text: `*${level}*` },
    description: { type: "mrkdwn", text: levelDescription(language, level) },
    value: level,
  };
}

interface EscalationTarget {
  nodeId: string | null;
  absenceIds: string[];
  content: string;
}

export async function postAbsenceEscalation(params: {
  channelId: string;
  threadTs: string;
  authorSlackId?: string;
  absenceIds: string[];
  content: string;
  writeAccess: string[];
  absence: AbsenceRecordedData;
}): Promise<boolean> {
  if (params.absence.working) return false;
  if (params.writeAccess.includes("external/all") || params.writeAccess.some((level) => level.startsWith("external/"))) {
    return false;
  }
  const proposal: Proposal = isPrivate(params.writeAccess)
    ? { options: ["internal", "external/all"], preselected: ["internal", "external/all"] }
    : { options: ["external/all"], preselected: ["external/all"] };
  return postEscalationQuestion(
    params.channelId,
    { ts: params.threadTs, user: params.authorSlackId ?? "" },
    { nodeId: null, absenceIds: params.absenceIds, content: params.content },
    proposal,
    params.writeAccess,
    params.absence,
  );
}

async function postEscalationQuestion(
  channelId: string,
  original: Pick<BufferedMessage, "ts" | "user">,
  target: EscalationTarget,
  proposal: Proposal,
  writeAccess: string[],
  absence: AbsenceRecordedData | null,
): Promise<boolean> {
  const isAbsence = target.absenceIds.length > 0;
  if (isAbsence && (await channelAudience(channelId)) === "external") return false;
  const language: Lang = (await channelLanguage(channelId)).code === "pl" ? "pl" : "en";
  const prompt = escalationPromptText(language, target.content, currentLevelText(language, writeAccess), isAbsence);
  const initial = proposal.options.filter((level) => proposal.preselected.includes(level)).map((level) => checkboxOption(level, language));
  const checkboxes: Record<string, unknown> = {
    type: "checkboxes",
    action_id: LEVELS_ACTION_ID,
    options: proposal.options.map((level) => checkboxOption(level, language)),
  };
  if (initial.length > 0) checkboxes.initial_options = initial;

  const blocks = [
    { type: "section", block_id: LEVELS_BLOCK_ID, text: { type: "mrkdwn", text: prompt }, accessory: checkboxes },
    {
      type: "actions",
      elements: [
        {
          type: "button",
          action_id: "memory_escalation_save",
          style: "primary",
          text: { type: "plain_text", text: language === "pl" ? "Zapisz" : "Save", emoji: true },
        },
        {
          type: "button",
          action_id: "memory_escalation_cancel",
          text: { type: "plain_text", text: language === "pl" ? "Anuluj" : "Cancel", emoji: true },
        },
      ],
    },
  ];

  const response = await post("chat.postMessage", { channel: channelId, thread_ts: original.ts, text: prompt, blocks });
  if (!response.ok) {
    log.error(`Classifier ask_human: failed to post: ${response.error}`);
    return false;
  }
  await putConfirmation(response.body.ts, channelId, {
    node_id: target.nodeId,
    absence_ids: target.absenceIds,
    options: proposal.options,
    preselected: proposal.preselected,
    write_access: writeAccess,
    lang: language,
    ...(original.user ? { author_slack_id: original.user } : {}),
    ...(absence ? { absence } : {}),
  });
  log.info(`Classifier ask_human: posted escalation prompt on ${channelId}/${original.ts} (options: ${proposal.options.join(", ")})`);
  return true;
}

export function canResolveEscalation(payload: Pick<ConfirmationPayload, "author_slack_id">, slackUserId: string | undefined): boolean {
  return !payload.author_slack_id || payload.author_slack_id === slackUserId;
}

export async function resolveEscalation(
  decision: "save" | "cancel",
  selectedLevels: string[],
  channelId: string,
  botTs: string,
  clicker: { slackUserId: string | undefined; threadTs: string | undefined },
): Promise<void> {
  const pending = await getConfirmation(botTs);
  if (!pending || pending.channelId !== channelId) {
    log.debug(`Classifier resolve_escalation: no pending entry for ${botTs}`);
    return;
  }
  if (!canResolveEscalation(pending.payload, clicker.slackUserId)) {
    log.info(`Classifier resolve_escalation: ${clicker.slackUserId} is not the author of ${botTs}, ignoring`);
    if (clicker.slackUserId) {
      await post("chat.postEphemeral", {
        channel: channelId,
        thread_ts: clicker.threadTs,
        user: clicker.slackUserId,
        text:
          pending.payload.lang === "pl"
            ? "Tylko autor wiadomości może zdecydować, komu udostępnić tę notatkę."
            : "Only the author of the message can decide who this note is shared with.",
      });
    }
    return;
  }
  await deleteConfirmation(botTs);
  const { payload } = pending;
  const levels = decision === "save" ? selectedLevels.filter((level) => payload.options.includes(level)) : [];
  const outcome = await applyEscalation(levels, payload);
  await post("chat.update", {
    channel: channelId,
    ts: botTs,
    text: outcome,
    blocks: [{ type: "section", text: { type: "mrkdwn", text: outcome } }],
  });
  if (payload.absence) await sendEvent(EVENTS.absenceShared, payload.absence);
}

export async function preselectedLevels(botTs: string): Promise<string[]> {
  return (await getConfirmation(botTs))?.payload.preselected ?? [];
}

const formatLevels = (levels: string[]) => levels.map((level) => `\`${level}\``).join(", ");

async function recordedAbsenceIds({ userId, startDate, endDate }: AbsenceRecordedData): Promise<string[]> {
  const rows = await overlappingAbsences(userId, startDate, endDate);
  return rows.filter((row) => row.startDate === startDate && row.endDate === endDate).map((row) => row.id);
}

async function applyEscalation(levels: string[], payload: ConfirmationPayload): Promise<string> {
  const language = payload.lang ?? "en";
  const writeAccess = payload.write_access;
  if (levels.length === 0) {
    return language === "pl"
      ? `👌 OK, notatka zostaje ${currentLevelText("pl", writeAccess)}.`
      : `👌 OK, the note stays ${currentLevelText("en", writeAccess)}.`;
  }

  const absenceIds = payload.absence_ids ?? (payload.absence ? await recordedAbsenceIds(payload.absence) : []);
  const applied: string[] = [];
  const failed: string[] = [];
  const ordered = [...levels].sort((a, b) => (a === "internal" ? 0 : 1) - (b === "internal" ? 0 : 1));
  for (const level of ordered) {
    if (absenceIds.length > 0) {
      try {
        if ((await addAbsencesAccess(absenceIds, level)) > 0) {
          applied.push(level);
        } else {
          failed.push(level);
        }
      } catch (error) {
        log.warn(`Classifier widen_absence_access failed for ${absenceIds.join(", ")}: ${(error as Error).message}`);
        failed.push(level);
      }
      continue;
    }
    if (payload.absence || !payload.node_id) {
      failed.push(level);
      continue;
    }
    const base = isPrivate(writeAccess) ? [...writeAccess, "internal"] : writeAccess;
    const result = await escalateNoteAccess(payload.node_id, level, [...new Set([...base, ...applied])]);
    if (result.ok) {
      applied.push(level);
    } else {
      log.warn(`Classifier escalation to ${level} failed for ${payload.node_id}: ${JSON.stringify(result.error)}`);
      failed.push(level);
    }
  }

  if (applied.length === 0) {
    return language === "pl"
      ? `⚠️ Nie udało się rozszerzyć dostępu — notatka zostaje ${currentLevelText("pl", writeAccess)}.`
      : `⚠️ Couldn't widen access — the note stays ${currentLevelText("en", writeAccess)}.`;
  }
  if (failed.length === 0) {
    return language === "pl" ? `✅ Zapisane też jako ${formatLevels(applied)}.` : `✅ Also saved as ${formatLevels(applied)}.`;
  }
  return language === "pl"
    ? `✅ Zapisane też jako ${formatLevels(applied)}.\n⚠️ Nie udało się: ${formatLevels(failed)}.`
    : `✅ Also saved as ${formatLevels(applied)}.\n⚠️ Couldn't save: ${formatLevels(failed)}.`;
}

const CHANNEL_TYPES: Record<string, string> = {
  project_internal: "private project channel (team only — client cannot see this)",
  project_external: "shared with client (external/<client_id>)",
  company_channel: "internal company channel",
  priv_channel: "direct message / private channel (priv)",
};

const RESOLVED_SCOPES: Record<string, string> = {
  priv_channel: "private/<user_id> — the author's own space; sharing wider is confirmed by them",
  company_channel: "internal",
  project_internal: "internal",
  project_external: "internal + external/<client_id>",
};

function formatMessage(message: BufferedMessage, batch: Batch): string {
  const { kind } = batch;
  const userId = authorId(batch, message);
  const absences = userId ? batch.absences.get(userId) : undefined;
  return `Channel: ${kind}
Channel type: ${CHANNEL_TYPES[kind] ?? "unknown"}
Resolved scope: ${RESOLVED_SCOPES[kind] ?? "none"}
User: ${message.user_name ?? message.user ?? "unknown"}
${absences ? `Absences already recorded for this user: ${absences.join(", ")}\n` : ""}${replyContext(batch.repliesTo.get(message.ts))}Message: "${message.text ?? ""}"
`;
}

const REPLY_CONTEXT_LIMIT = 600;

export function replyContext(assistantMessage: string | undefined): string {
  if (!assistantMessage) return "";
  const text = assistantMessage.length > REPLY_CONTEXT_LIMIT ? `${assistantMessage.slice(0, REPLY_CONTEXT_LIMIT)}…` : assistantMessage;
  return `Manfrod's latest message before this one, for context (the message may answer it or be about something else): "${text}"\n`;
}

export function parseBulkResponse(raw: string): { ok: true; results: Result[] } | { ok: false; error: string } {
  const cleaned = raw
    .replace(/```json\s*/gi, "")
    .replaceAll("```", "")
    .trim();
  try {
    const parsed = JSON.parse(cleaned);
    return Array.isArray(parsed) ? { ok: true, results: parsed } : { ok: false, error: "expected JSON array, got object or scalar" };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}
