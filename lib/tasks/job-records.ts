import { and, asc, count, desc, eq, gte, like, sql } from "drizzle-orm";
import { getUser, isAdmin, isUuid } from "../accounts.ts";
import { db, tables, type Db } from "../db/index.ts";
import type { RecurringJobEvent, RecurringJobRecord, RecurringReminder } from "../db/schema.ts";
import { getRecurringReminderById, getRecurringReminderByName } from "../memory/reminders.ts";
import { RECURRING_KEY_PREFIX } from "../proactive-limits.ts";
import { formatLocal } from "../time.ts";

const { proactiveThreads, recurringJobEvents, recurringJobRecords } = tables;

export const PROMPT_RECORDS = 40;
export const PROMPT_EVENTS = 10;
export const MAX_LISTED_EVENTS = 200;
const DEFAULT_LISTED_EVENTS = 50;
const PROMPT_DATA_CHARS = 800;
const PROMPT_SUMMARY_CHARS = 200;

const utcNow = sql`timezone('UTC'::text, now())`;

export type JobData = Record<string, unknown>;

export interface JobLocation {
  name?: string | null;
  reminderId: string | null;
  sessionKey: string | null;
}

export type JobLookup = { ok: true; reminder: RecurringReminder } | { ok: false; error: string };

async function threadReminderId(sessionKey: string | null): Promise<string | null> {
  const [channelId, threadTs] = sessionKey?.split(":") ?? [];
  if (!channelId || !threadTs) return null;
  const [row] = await db
    .select({ key: proactiveThreads.threadKey })
    .from(proactiveThreads)
    .where(
      and(
        eq(proactiveThreads.channelId, channelId),
        eq(proactiveThreads.threadTs, threadTs),
        like(proactiveThreads.threadKey, `${RECURRING_KEY_PREFIX}%`),
      ),
    )
    .limit(1);
  return row?.key?.slice(RECURRING_KEY_PREFIX.length) ?? null;
}

async function currentReminder(sessionKey: string | null, reminderId: string | null): Promise<RecurringReminder | null> {
  const id = reminderId ?? (await threadReminderId(sessionKey));
  return id ? getRecurringReminderById(id) : null;
}

export async function findJob(userId: string, where: JobLocation): Promise<JobLookup> {
  const name = where.name?.trim();
  const reminder = name
    ? isUuid(name)
      ? await getRecurringReminderById(name)
      : await getRecurringReminderByName(name)
    : await currentReminder(where.sessionKey, where.reminderId);
  if (!reminder) {
    return {
      ok: false,
      error: name
        ? `There is no recurring job '${name}'; check the names with list-recurring-reminders.`
        : "This conversation doesn't belong to a recurring job; give its reminder_name.",
    };
  }
  if (reminder.userId !== userId && !isAdmin(await getUser(userId))) {
    const owner = (await getUser(reminder.userId))?.name ?? "another person";
    return {
      ok: false,
      error: `Recurring job '${reminder.name}' belongs to ${owner}; only its owner or an admin can read or change its records and events.`,
    };
  }
  return { ok: true, reminder };
}

export interface JobRecordInput {
  recordKey: string;
  label?: string;
  status?: string;
  data?: JobData;
}

export async function upsertJobRecord(
  reminderId: string,
  record: JobRecordInput,
  executor: Pick<Db, "insert"> = db,
): Promise<RecurringJobRecord> {
  const data = JSON.stringify(record.data ?? {});
  const [saved] = await executor
    .insert(recurringJobRecords)
    .values({
      reminderId,
      recordKey: record.recordKey,
      label: record.label ?? "",
      status: record.status ?? "active",
      data: sql`jsonb_strip_nulls(${data}::jsonb)`,
    })
    .onConflictDoUpdate({
      target: [recurringJobRecords.reminderId, recurringJobRecords.recordKey],
      set: {
        ...(record.label !== undefined ? { label: record.label } : {}),
        ...(record.status !== undefined ? { status: record.status } : {}),
        data: sql`jsonb_strip_nulls(${recurringJobRecords.data} || ${data}::jsonb)`,
        updatedAt: utcNow,
      },
    })
    .returning();
  return saved;
}

export async function deleteJobRecord(reminderId: string, recordKey: string): Promise<boolean> {
  const deleted = await db
    .delete(recurringJobRecords)
    .where(and(eq(recurringJobRecords.reminderId, reminderId), eq(recurringJobRecords.recordKey, recordKey)))
    .returning({ id: recurringJobRecords.id });
  return deleted.length > 0;
}

export async function listJobRecords(reminderId: string): Promise<RecurringJobRecord[]> {
  return db
    .select()
    .from(recurringJobRecords)
    .where(eq(recurringJobRecords.reminderId, reminderId))
    .orderBy(desc(recurringJobRecords.updatedAt), asc(recurringJobRecords.recordKey));
}

export interface JobEventInput {
  recordKey?: string | null;
  kind: string;
  summary: string;
  data?: JobData;
}

export async function logJobEvent(reminderId: string, event: JobEventInput): Promise<RecurringJobEvent> {
  const [logged] = await db
    .insert(recurringJobEvents)
    .values({ reminderId, recordKey: event.recordKey ?? null, kind: event.kind, summary: event.summary, data: event.data ?? {} })
    .returning();
  return logged;
}

export interface JobEventFilter {
  recordKey?: string | null;
  sinceDays?: number;
  limit?: number;
}

export interface JobEventList {
  events: RecurringJobEvent[];
  counts: { kind: string; total: number }[];
}

export async function listJobEvents(reminderId: string, filter: JobEventFilter = {}): Promise<JobEventList> {
  const matching = and(
    eq(recurringJobEvents.reminderId, reminderId),
    filter.recordKey ? eq(recurringJobEvents.recordKey, filter.recordKey) : undefined,
    filter.sinceDays ? gte(recurringJobEvents.insertedAt, sql`${utcNow} - make_interval(days => ${filter.sinceDays})`) : undefined,
  );
  const [events, counts] = await Promise.all([
    db
      .select()
      .from(recurringJobEvents)
      .where(matching)
      .orderBy(desc(recurringJobEvents.insertedAt), desc(recurringJobEvents.id))
      .limit(Math.min(filter.limit ?? DEFAULT_LISTED_EVENTS, MAX_LISTED_EVENTS)),
    db
      .select({ kind: recurringJobEvents.kind, total: count() })
      .from(recurringJobEvents)
      .where(matching)
      .groupBy(recurringJobEvents.kind)
      .orderBy(asc(recurringJobEvents.kind)),
  ]);
  return { events, counts };
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const dataText = (data: unknown, max: number) => {
  const json = JSON.stringify(data ?? {});
  return json === "{}" ? "" : ` ${clip(json, max)}`;
};

export function describeRecord(record: RecurringJobRecord, dataChars = Infinity): string {
  const label = record.label ? ` "${oneLine(record.label)}"` : "";
  return `- ${record.recordKey}${label} [${record.status}], updated ${formatLocal(record.updatedAt)}:${dataText(record.data, dataChars) || " (no data)"}`;
}

export function describeEvent(event: RecurringJobEvent, summaryChars = Infinity): string {
  const about = event.recordKey ? ` ${event.recordKey}` : "";
  return `- ${formatLocal(event.insertedAt)} ${event.kind}${about}: ${clip(oneLine(event.summary), summaryChars)}${dataText(event.data, summaryChars)}`;
}

export async function jobRecordsPrompt(sessionKey: string | null, reminderId: string | null = null): Promise<string> {
  const reminder = await currentReminder(sessionKey, reminderId);
  if (!reminder) return "";
  const [records, { events }] = await Promise.all([listJobRecords(reminder.id), listJobEvents(reminder.id, { limit: PROMPT_EVENTS })]);
  const hidden = records.slice(PROMPT_RECORDS).map((record) => record.recordKey);
  const recordLines = [
    ...records.slice(0, PROMPT_RECORDS).map((record) => describeRecord(record, PROMPT_DATA_CHARS)),
    ...(hidden.length > 0 ? [`- and ${hidden.length} more, read with list-job-events and their record_key: ${hidden.join(", ")}`] : []),
  ];
  return `[Job state records]
This conversation belongs to the recurring job '${reminder.name}'. Below is its saved state (times in Warsaw time). It is the current truth about the people and things the job tracks: trust it over your notes and older messages. When something changes, save it with upsert-job-record; when you ask, get an answer, skip or finish something, write it down with log-job-event. Both default to this job. Never keep this state in notes or in the job's instructions.
Records:
${recordLines.join("\n") || "- (none yet)"}
Latest events, newest first (list-job-events has the full history):
${events.map((event) => describeEvent(event, PROMPT_SUMMARY_CHARS)).join("\n") || "- (none yet)"}`;
}
