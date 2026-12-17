import { and, asc, eq, gte, inArray, lt, lte, sql } from "drizzle-orm";
import { isUuid } from "./accounts.ts";
import { db, tables } from "./db/index.ts";
import type { Absence } from "./db/schema.ts";
import { cancelReservationsBetween } from "./desks.ts";
import { logger } from "./log.ts";
import { accessOverlaps, isPrivate, privateLevel } from "./memory/access.ts";
import { refreshPlans } from "./office/plan.ts";
import { addDays, compareDates, datesBetween, isValidIsoDate, localToday } from "./time.ts";

const { absences, officePresence, users } = tables;
const log = logger("Absences");

export type AbsenceKind = "off" | "working_away";

export interface AbsenceWithUser extends Absence {
  userName: string | null;
  userSlackId: string | null;
}

export interface UpsertAbsenceInput {
  userId: string;
  startDate: string;
  endDate: string;
  kind: AbsenceKind;
  details: string;
  access: string[];
  replaceAccess?: boolean;
  source?: string;
}

export interface UpsertAbsenceResult {
  absence: Absence;
  outcome: "created" | "replaced";
  freedDesks: string[];
  refreshedPlans: string[];
}

export interface DeleteAbsencesResult {
  deleted: Absence[];
  refreshedPlans: string[];
}

export function formatAbsenceRange(startDate: string, endDate: string): string {
  return startDate === endDate ? startDate : `${startDate}..${endDate}`;
}

export function absenceKindLabel(kind: string): string {
  return kind === "working_away" ? "praca poza biurem" : "urlop/wolne";
}

export async function listAbsences(
  readableLevels: string[],
  opts: { userId?: string; from?: string; to?: string } = {},
): Promise<AbsenceWithUser[]> {
  if (readableLevels.length === 0) return [];
  if (opts.userId !== undefined && !isUuid(opts.userId)) return [];
  if (opts.from !== undefined && !isValidIsoDate(opts.from)) return [];
  if (opts.to !== undefined && !isValidIsoDate(opts.to)) return [];

  const conditions = [accessOverlaps(absences.access, readableLevels)];
  if (opts.userId) conditions.push(eq(absences.userId, opts.userId));
  if (opts.from) conditions.push(gte(absences.endDate, opts.from));
  if (opts.to) conditions.push(lte(absences.startDate, opts.to));

  const rows = await db
    .select({
      absence: absences,
      userName: users.name,
      userSlackId: users.slackId,
    })
    .from(absences)
    .leftJoin(users, eq(users.id, absences.userId))
    .where(and(...conditions))
    .orderBy(asc(absences.startDate), asc(absences.endDate));

  return rows.map((row) => ({
    ...row.absence,
    userName: row.userName,
    userSlackId: row.userSlackId,
  }));
}

export async function getAbsence(id: string): Promise<Absence | null> {
  if (!isUuid(id)) return null;
  const [row] = await db.select().from(absences).where(eq(absences.id, id)).limit(1);
  return row ?? null;
}

export async function overlappingAbsences(userId: string, startDate: string, endDate: string): Promise<Absence[]> {
  if (!isUuid(userId) || !isValidIsoDate(startDate) || !isValidIsoDate(endDate)) return [];
  return db
    .select()
    .from(absences)
    .where(and(eq(absences.userId, userId), lte(absences.startDate, endDate), gte(absences.endDate, startDate)))
    .orderBy(asc(absences.startDate), asc(absences.endDate));
}

export async function upcomingAbsences(userId: string, today: string): Promise<Absence[]> {
  if (!isUuid(userId) || !isValidIsoDate(today)) return [];
  return db
    .select()
    .from(absences)
    .where(and(eq(absences.userId, userId), gte(absences.endDate, today)))
    .orderBy(asc(absences.startDate), asc(absences.endDate));
}

async function safeRefreshPlans(dates: string[]): Promise<string[]> {
  if (dates.length === 0) return [];
  try {
    return await refreshPlans(dates);
  } catch (error) {
    log.warn(`Absences: refreshing desk plans failed: ${(error as Error).message}`);
    return [];
  }
}

function upcomingDates(ranges: { startDate: string; endDate: string }[], today: string): string[] {
  const days = new Set<string>();
  for (const range of ranges) {
    if (compareDates(range.endDate, today) < 0) continue;
    const from = compareDates(range.startDate, today) < 0 ? today : range.startDate;
    for (const date of datesBetween(from, range.endDate)) days.add(date);
  }
  return [...days].sort();
}

function sharedAccess(userId: string, rows: Absence[]): string[] {
  const shared = rows[0].access.filter((level) => rows.every((row) => row.access.includes(level)));
  if (shared.length > 0) return shared;
  return rows.some((row) => isPrivate(row.access)) ? [privateLevel(userId)] : ["internal"];
}

interface DateRange {
  startDate: string;
  endDate: string;
}

function contiguousRanges(dates: string[]): DateRange[] {
  const ranges: DateRange[] = [];
  for (const date of [...new Set(dates)].sort()) {
    const last = ranges.at(-1);
    if (last && addDays(last.endDate, 1) === date) last.endDate = date;
    else ranges.push({ startDate: date, endDate: date });
  }
  return ranges;
}

function subtractRanges(from: DateRange[], cuts: DateRange[]): DateRange[] {
  return cuts.reduce(
    (ranges, cut) =>
      ranges.flatMap((range) => {
        if (cut.endDate < range.startDate || cut.startDate > range.endDate) return [range];
        const before = { startDate: range.startDate, endDate: addDays(cut.startDate, -1) };
        const after = { startDate: addDays(cut.endDate, 1), endDate: range.endDate };
        return [before, after].filter((part) => part.startDate <= part.endDate);
      }),
    from,
  );
}

export async function addLeave(input: { userId: string; dates: string[]; details: string; source: string }): Promise<Absence[]> {
  if (!isUuid(input.userId)) throw new Error("userId must be a valid UUID");
  if (input.dates.length === 0 || !input.dates.every(isValidIsoDate)) throw new Error("Invalid absence dates");
  const requested = contiguousRanges(input.dates);
  return db.transaction(async (tx) => {
    const overlapping = await tx
      .select()
      .from(absences)
      .where(
        and(
          eq(absences.userId, input.userId),
          lte(absences.startDate, requested.at(-1)!.endDate),
          gte(absences.endDate, requested[0].startDate),
        ),
      )
      .for("update");
    for (const row of overlapping.filter(({ kind }) => kind === "working_away")) {
      const [first, ...rest] = subtractRanges([{ startDate: row.startDate, endDate: row.endDate }], requested);
      if (!first) {
        await tx.delete(absences).where(eq(absences.id, row.id));
        continue;
      }
      if (first.startDate === row.startDate && first.endDate === row.endDate) continue;
      await tx
        .update(absences)
        .set({ ...first, updatedAt: new Date() })
        .where(eq(absences.id, row.id));
      const { userId, kind, details, access, source } = row;
      if (rest.length > 0) await tx.insert(absences).values(rest.map((part) => ({ ...part, userId, kind, details, access, source })));
    }
    const missing = subtractRanges(
      requested,
      overlapping.filter(({ kind }) => kind === "off"),
    );
    if (missing.length === 0) return [];
    return tx
      .insert(absences)
      .values(
        missing.map((range) => ({
          ...range,
          userId: input.userId,
          kind: "off",
          details: input.details.trim(),
          access: ["internal"],
          source: input.source,
        })),
      )
      .returning();
  });
}

export async function upsertAbsence(input: UpsertAbsenceInput): Promise<UpsertAbsenceResult> {
  if (!isUuid(input.userId)) throw new Error("userId must be a valid UUID");
  if (!isValidIsoDate(input.startDate) || !isValidIsoDate(input.endDate)) throw new Error("Invalid absence dates");
  if (compareDates(input.endDate, input.startDate) < 0) throw new Error("endDate must not be before startDate");
  const access = [...new Set(input.access)];
  if (access.length === 0) throw new Error("access: should have at least 1 item(s)");
  const details = input.details.trim();
  const source = input.source ?? "tool";

  const { absence, outcome, previous } = await db.transaction(async (tx) => {
    const overlapping = await tx
      .select()
      .from(absences)
      .where(and(eq(absences.userId, input.userId), lte(absences.startDate, input.endDate), gte(absences.endDate, input.startDate)))
      .orderBy(asc(absences.startDate), asc(absences.endDate));

    if (overlapping.length === 0) {
      const [created] = await tx
        .insert(absences)
        .values({
          userId: input.userId,
          startDate: input.startDate,
          endDate: input.endDate,
          kind: input.kind,
          details,
          access,
          source,
        })
        .returning();
      return { absence: created, outcome: "created" as const, previous: [] as Absence[] };
    }

    const [kept, ...others] = overlapping;
    if (others.length > 0) {
      await tx.delete(absences).where(
        inArray(
          absences.id,
          others.map((row) => row.id),
        ),
      );
    }
    const [updated] = await tx
      .update(absences)
      .set({
        startDate: input.startDate,
        endDate: input.endDate,
        kind: input.kind,
        details,
        access: input.replaceAccess ? access : sharedAccess(input.userId, overlapping),
        source,
        updatedAt: new Date(),
      })
      .where(eq(absences.id, kept.id))
      .returning();
    return { absence: updated, outcome: "replaced" as const, previous: overlapping };
  });

  const today = localToday();
  let freedDesks: string[] = [];
  if (compareDates(input.endDate, today) >= 0) {
    const from = compareDates(input.startDate, today) < 0 ? today : input.startDate;
    try {
      freedDesks = await cancelReservationsBetween(input.userId, from, input.endDate);
    } catch (error) {
      log.warn(`Absences: cancelling desk reservations failed: ${(error as Error).message}`);
    }
  }
  const affected = upcomingDates([...previous, { startDate: input.startDate, endDate: input.endDate }], today);
  const refreshedPlans = await safeRefreshPlans(affected);
  return { absence, outcome, freedDesks, refreshedPlans };
}

export async function addAbsencesAccess(ids: string[], level: string): Promise<number> {
  const valid = ids.filter(isUuid);
  if (valid.length === 0) return 0;
  const result = await db
    .update(absences)
    .set({
      access: sql`CASE WHEN ${level} = ANY(${absences.access}) THEN ${absences.access} ELSE array_append(${absences.access}, ${level}::varchar) END`,
      updatedAt: new Date(),
    })
    .where(inArray(absences.id, valid));
  return result.rowCount ?? 0;
}

export async function deleteAbsences(userId: string, startDate: string, endDate: string): Promise<DeleteAbsencesResult> {
  if (!isUuid(userId) || !isValidIsoDate(startDate) || !isValidIsoDate(endDate)) return { deleted: [], refreshedPlans: [] };
  const overlapping = await overlappingAbsences(userId, startDate, endDate);
  if (overlapping.length === 0) return { deleted: [], refreshedPlans: [] };

  const minStart = [startDate, ...overlapping.map((row) => row.startDate)].sort()[0];
  const maxEnd = [endDate, ...overlapping.map((row) => row.endDate)].sort().at(-1)!;

  await db.transaction(async (tx) => {
    await tx.delete(absences).where(
      inArray(
        absences.id,
        overlapping.map((row) => row.id),
      ),
    );
    await tx
      .delete(officePresence)
      .where(
        and(
          eq(officePresence.userId, userId),
          eq(officePresence.status, "leave"),
          gte(officePresence.date, minStart),
          lte(officePresence.date, maxEnd),
        ),
      );
  });

  const refreshedPlans = await safeRefreshPlans(upcomingDates([{ startDate: minStart, endDate: maxEnd }], localToday()));
  return { deleted: overlapping, refreshedPlans };
}

export async function updateAbsenceById(
  id: string,
  patch: { startDate?: string; endDate?: string; kind?: AbsenceKind; details?: string },
): Promise<Absence | null> {
  if (!isUuid(id)) return null;
  const [existing] = await db.select().from(absences).where(eq(absences.id, id)).limit(1);
  if (!existing) return null;
  const startDate = patch.startDate ?? existing.startDate;
  const endDate = patch.endDate ?? existing.endDate;
  if (!isValidIsoDate(startDate) || !isValidIsoDate(endDate) || compareDates(endDate, startDate) < 0) {
    throw new Error("Invalid absence dates");
  }
  const [updated] = await db
    .update(absences)
    .set({
      startDate,
      endDate,
      kind: patch.kind ?? existing.kind,
      details: patch.details !== undefined ? patch.details.trim() : existing.details,
      updatedAt: new Date(),
    })
    .where(eq(absences.id, id))
    .returning();
  return updated ?? null;
}

export async function deleteAbsenceById(id: string): Promise<Absence | null> {
  if (!isUuid(id)) return null;
  const [existing] = await db.select().from(absences).where(eq(absences.id, id)).limit(1);
  if (!existing) return null;
  await db.transaction(async (tx) => {
    await tx.delete(absences).where(eq(absences.id, id));
    await tx
      .delete(officePresence)
      .where(
        and(
          eq(officePresence.userId, existing.userId),
          eq(officePresence.status, "leave"),
          gte(officePresence.date, existing.startDate),
          lte(officePresence.date, existing.endDate),
        ),
      );
  });
  await safeRefreshPlans(upcomingDates([{ startDate: existing.startDate, endDate: existing.endDate }], localToday()));
  return existing;
}

export async function deleteAbsencesEndedBefore(date: string): Promise<number> {
  if (!isValidIsoDate(date)) return 0;
  const result = await db.delete(absences).where(lt(absences.endDate, date));
  return result.rowCount ?? 0;
}
