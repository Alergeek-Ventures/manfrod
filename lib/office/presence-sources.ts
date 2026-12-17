import { and, eq, gte, inArray, lte } from "drizzle-orm";
import { db, tables } from "../db/index.ts";
import type { OfficePresence } from "../db/schema.ts";
import type { AbsenceSignal } from "./presence-resolve.ts";

const { absences, deskReservations, desks, officeMembers, officePresence, users } = tables;

export interface PersonRef {
  userId: string;
  name: string | null;
  slackId: string;
}

export async function loadMembers(layoutId: string): Promise<PersonRef[]> {
  return db
    .select({ userId: users.id, name: users.name, slackId: users.slackId })
    .from(officeMembers)
    .innerJoin(users, eq(users.id, officeMembers.userId))
    .where(eq(officeMembers.layoutId, layoutId));
}

export async function loadDeskOwners(layoutId: string): Promise<PersonRef[]> {
  return db
    .selectDistinct({ userId: users.id, name: users.name, slackId: users.slackId })
    .from(desks)
    .innerJoin(users, eq(users.id, desks.ownerUserId))
    .where(and(eq(desks.layoutId, layoutId), eq(desks.active, true)));
}

export async function loadPeople(userIds: string[]): Promise<PersonRef[]> {
  if (userIds.length === 0) return [];
  return db.select({ userId: users.id, name: users.name, slackId: users.slackId }).from(users).where(inArray(users.id, userIds));
}

export async function loadStatedOffice(date: string): Promise<PersonRef[]> {
  return db
    .select({ userId: users.id, name: users.name, slackId: users.slackId })
    .from(officePresence)
    .innerJoin(users, eq(users.id, officePresence.userId))
    .where(and(eq(officePresence.date, date), eq(officePresence.status, "office")));
}

export async function loadManualSeats(layoutId: string, date: string) {
  const rows = await db
    .select({ userId: deskReservations.userId, guestName: deskReservations.guestName, name: users.name, slackId: users.slackId })
    .from(deskReservations)
    .innerJoin(desks, eq(desks.id, deskReservations.deskId))
    .leftJoin(users, eq(users.id, deskReservations.userId))
    .where(
      and(eq(desks.layoutId, layoutId), eq(desks.active, true), eq(deskReservations.date, date), eq(deskReservations.source, "manual")),
    );
  return rows.map((row) => ({
    userId: row.userId,
    guestName: row.guestName,
    name: row.name ?? row.guestName ?? row.slackId ?? "?",
    slackId: row.slackId,
  }));
}

export async function loadExplicit(userIds: string[], date: string): Promise<OfficePresence[]> {
  if (userIds.length === 0) return [];
  return db
    .select()
    .from(officePresence)
    .where(and(eq(officePresence.date, date), inArray(officePresence.userId, userIds)));
}

export async function loadAbsences(userIds: string[], date: string): Promise<Map<string, AbsenceSignal[]>> {
  const byUser = new Map<string, AbsenceSignal[]>();
  if (userIds.length === 0) return byUser;
  const rows = await db
    .select({ userId: absences.userId, kind: absences.kind, details: absences.details })
    .from(absences)
    .where(and(inArray(absences.userId, userIds), lte(absences.startDate, date), gte(absences.endDate, date)));
  for (const row of rows) {
    const kind = row.kind === "working_away" ? "working_away" : "off";
    byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), { kind, details: row.details }]);
  }
  return byUser;
}

export async function loadReservationDates(layoutId: string, userIds: string[], from: string, to: string): Promise<Map<string, string[]>> {
  const byUser = new Map<string, string[]>();
  if (userIds.length === 0) return byUser;
  const rows = await db
    .select({ userId: deskReservations.userId, date: deskReservations.date })
    .from(deskReservations)
    .innerJoin(desks, eq(desks.id, deskReservations.deskId))
    .where(
      and(
        eq(desks.layoutId, layoutId),
        eq(deskReservations.source, "manual"),
        inArray(deskReservations.userId, userIds),
        gte(deskReservations.date, from),
        lte(deskReservations.date, to),
      ),
    );
  for (const row of rows) {
    if (!row.userId) continue;
    byUser.set(row.userId, [...(byUser.get(row.userId) ?? []), row.date]);
  }
  return byUser;
}
