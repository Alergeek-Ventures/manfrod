import { Cron } from "croner";
import { and, asc, eq } from "drizzle-orm";
import { db, tables, type Db } from "../db/index.ts";
import type { RecurringReminder, User } from "../db/schema.ts";
import { emit } from "../events/index.ts";
import { cancelPendingTriggerJobs } from "../jobs/index.ts";
import { isValidTimezone } from "../time.ts";
import { isUuid } from "../accounts.ts";
import { ValidationError } from "./nodes.ts";

const { recurringReminders, users } = tables;

export type ReminderWithUser = RecurringReminder & { user: User | null };

export const MIN_INTERVAL_MINUTES = 60;
export const MAX_RUNS_PER_DAY = 4;
const INTERVAL_SAMPLE_RUNS = 48;
const DAYS_SAMPLED = 7;

export function validateCron(cron: string): string | null {
  let schedule: Cron;
  try {
    schedule = new Cron(cron, { paused: true });
  } catch (error) {
    return `invalid cron expression: ${(error as Error).message}`;
  }
  const runs = schedule.nextRuns(INTERVAL_SAMPLE_RUNS);
  const shortest = runs.slice(1).reduce((min, run, index) => Math.min(min, run.getTime() - runs[index].getTime()), Infinity);
  if (shortest < MIN_INTERVAL_MINUTES * 60_000)
    return `runs more often than once an hour; each run is a full agent turn, so pick a sparser schedule`;
  return frequencyError(cron);
}

export function frequencyError(cron: string, timezone = "Europe/Warsaw"): string | null {
  const runs = maxRunsPerDay(cron, timezone);
  return runs > MAX_RUNS_PER_DAY
    ? `runs up to ${runs} times a day, more than ${MAX_RUNS_PER_DAY}; each run is a full agent turn. For work at exact times (e.g. right before each person's deadline), run once a day and have that run schedule schedule-followup-check calls with working_hours in the job's thread`
    : null;
}

export function maxRunsPerDay(cron: string, timezone = "Europe/Warsaw"): number {
  let schedule: Cron;
  try {
    schedule = new Cron(cron, { paused: true, timezone });
  } catch {
    return 0;
  }
  const until = Date.now() + DAYS_SAMPLED * 86_400_000;
  const perDay = new Map<string, number>();
  for (const run of schedule.nextRuns(DAYS_SAMPLED * 24 * (60 / MIN_INTERVAL_MINUTES))) {
    if (run.getTime() > until) break;
    const day = run.toLocaleDateString("en-CA", { timeZone: timezone });
    perDay.set(day, (perDay.get(day) ?? 0) + 1);
  }
  return Math.max(0, ...perDay.values());
}

function validate(attrs: Partial<RecurringReminder>, requireAll: boolean) {
  const errors: Record<string, string> = {};
  for (const field of ["name", "cron", "instructions"] as const) {
    const value = attrs[field];
    if ((requireAll && (value === undefined || value === null || value === "")) || value === "") {
      errors[field] = "can't be blank";
    }
  }
  if (typeof attrs.cron === "string" && attrs.cron !== "") {
    const cronError = validateCron(attrs.cron);
    if (cronError) errors.cron = cronError;
  }
  if (typeof attrs.timezone === "string" && !isValidTimezone(attrs.timezone)) errors.timezone = "unknown timezone";
  if (Object.keys(errors).length > 0) throw new ValidationError(errors);
}

export async function listAllRecurringReminders(): Promise<ReminderWithUser[]> {
  const rows = await db
    .select({ reminder: recurringReminders, user: users })
    .from(recurringReminders)
    .leftJoin(users, eq(users.id, recurringReminders.userId))
    .orderBy(asc(recurringReminders.name));
  return rows.map((row) => ({ ...row.reminder, user: row.user }));
}

export async function getRecurringReminderById(id: string): Promise<RecurringReminder | null> {
  if (!isUuid(id)) return null;
  const [row] = await db.select().from(recurringReminders).where(eq(recurringReminders.id, id)).limit(1);
  return row ?? null;
}

export async function listRecurringReminders(userId: string, opts: { enabled?: boolean } = {}): Promise<RecurringReminder[]> {
  return db
    .select()
    .from(recurringReminders)
    .where(
      and(eq(recurringReminders.userId, userId), opts.enabled === undefined ? undefined : eq(recurringReminders.enabled, opts.enabled)),
    )
    .orderBy(asc(recurringReminders.name));
}

export async function listEnabledReminders(): Promise<RecurringReminder[]> {
  return db.select().from(recurringReminders).where(eq(recurringReminders.enabled, true)).orderBy(asc(recurringReminders.name));
}

export async function getRecurringReminder(userId: string, id: string): Promise<RecurringReminder | null> {
  if (!isUuid(id)) return null;
  const [row] = await db
    .select()
    .from(recurringReminders)
    .where(and(eq(recurringReminders.userId, userId), eq(recurringReminders.id, id)))
    .limit(1);
  return row ?? null;
}

export interface NewRecurringReminder {
  name: string;
  cron: string;
  instructions: string;
  timezone?: string;
  enabled?: boolean;
  maxCostUsd?: string | null;
}

const isNameTaken = (error: unknown) => {
  const { code, cause } = error as { code?: string; cause?: { code?: string } };
  return (cause?.code ?? code) === "23505";
};

export async function getRecurringReminderByName(name: string): Promise<RecurringReminder | null> {
  const [row] = await db.select().from(recurringReminders).where(eq(recurringReminders.name, name)).limit(1);
  return row ?? null;
}

export async function insertRecurringReminder(
  executor: Pick<Db, "insert">,
  userId: string,
  attrs: NewRecurringReminder,
): Promise<RecurringReminder> {
  const values = { ...attrs, timezone: attrs.timezone ?? "Europe/Warsaw" };
  validate(values, true);

  try {
    const [reminder] = await executor
      .insert(recurringReminders)
      .values({ ...values, userId })
      .returning();
    return reminder;
  } catch (error) {
    if (isNameTaken(error)) throw new ValidationError({ name: "has already been taken" });
    throw error;
  }
}

export function announceReminderCreated(reminder: RecurringReminder): void {
  emit("recurring_reminder_created", {
    userId: reminder.userId,
    source: "memory",
    meta: { reminder_id: reminder.id, name: reminder.name },
  });
}

export async function createRecurringReminder(userId: string, attrs: NewRecurringReminder): Promise<RecurringReminder> {
  const reminder = await insertRecurringReminder(db, userId, attrs);
  announceReminderCreated(reminder);
  return reminder;
}

export async function updateRecurringReminder(
  userId: string,
  reminder: RecurringReminder,
  attrs: Partial<Pick<RecurringReminder, "cron" | "instructions" | "timezone" | "enabled" | "name">>,
): Promise<RecurringReminder> {
  validate(attrs, false);
  const cronChanged = attrs.cron !== undefined && attrs.cron !== reminder.cron;
  const [updated] = await db.update(recurringReminders).set(attrs).where(eq(recurringReminders.id, reminder.id)).returning();

  if (cronChanged) await cancelPendingTriggerJobs(updated.id);

  emit("recurring_reminder_updated", {
    userId,
    source: "memory",
    meta: { reminder_id: updated.id, name: updated.name, cron_changed: cronChanged },
  });
  return updated;
}

export async function deleteRecurringReminder(userId: string, reminderOrId: RecurringReminder | string): Promise<RecurringReminder | null> {
  const reminder = typeof reminderOrId === "string" ? await getRecurringReminder(userId, reminderOrId) : reminderOrId;
  if (!reminder) return null;

  await cancelPendingTriggerJobs(reminder.id);
  const [deleted] = await db.delete(recurringReminders).where(eq(recurringReminders.id, reminder.id)).returning();
  emit("recurring_reminder_deleted", {
    userId,
    source: "memory",
    meta: { reminder_id: deleted.id, name: deleted.name },
  });
  return deleted;
}
