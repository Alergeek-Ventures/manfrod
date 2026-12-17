import { and, eq, gte, inArray, lte } from "drizzle-orm";
import { db, tables } from "../db/index.ts";

const { absences, officePresence } = tables;

export const AWAY_STATUSES = ["remote", "leave"] as const;

export async function recordedAwayUserIds(date: string): Promise<Set<string>> {
  const [presenceRows, absenceRows] = await Promise.all([
    db
      .select({ userId: officePresence.userId })
      .from(officePresence)
      .where(and(eq(officePresence.date, date), inArray(officePresence.status, [...AWAY_STATUSES]))),
    db
      .select({ userId: absences.userId })
      .from(absences)
      .where(and(lte(absences.startDate, date), gte(absences.endDate, date))),
  ]);
  return new Set([...presenceRows.map((row) => row.userId), ...absenceRows.map((row) => row.userId)]);
}

export const CONFIRMED_AWAY_SOURCES: ReadonlySet<string> = new Set([
  "explicit_chat",
  "explicit_button",
  "firmowid_leave",
  "absence",
  "firmowid_session",
]);

export const isConfirmedAway = (person: { status: string; sources: readonly string[] }) =>
  (AWAY_STATUSES as readonly string[]).includes(person.status) && person.sources.some((source) => CONFIRMED_AWAY_SOURCES.has(source));
