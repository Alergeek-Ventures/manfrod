import { and, asc, eq, gte, lte } from "drizzle-orm";
import { isSystemUser, isUuid, listUsers } from "./accounts.ts";
import { overlappingAbsences } from "./absences.ts";
import { config } from "./config.ts";
import { db, tables } from "./db/index.ts";
import type { HolidayPlan } from "./db/schema.ts";
import { isEnabled } from "./nudges/store.ts";
import { listPublicHolidays } from "./google.ts";
import { logger } from "./log.ts";
import { deliverProactive } from "./proactive.ts";
import { addDays, isValidIsoDate, localToday } from "./time.ts";
import { routineText } from "./routines.ts";

const { holidayPlans, users } = tables;

export const ASK_DAYS_AHEAD = 14;
export const RECHECK_DAYS = 3;
const GROUP_GAP_DAYS = 4;
const EDGE_BRIDGE_DAYS = 2;
const LOOKBEHIND_DAYS = 7;
const LOOKAHEAD_DAYS = ASK_DAYS_AHEAD + 21;
const WEEKDAYS = ["nd.", "pon.", "wt.", "śr.", "czw.", "pt.", "sob."];

const log = logger("HolidayCheck");

export interface Holiday {
  date: string;
  name: string;
}

export interface Bridge {
  days: string[];
  offFrom: string;
  offTo: string;
}

export interface Period {
  start: string;
  end: string;
  holidays: Holiday[];
  bridges: Bridge[];
}

export type HolidayAction = "ask" | "reask";
export type HolidayPlanStatus = "asked" | "reasked" | "planned" | "working" | "off" | "unsure" | "declined";

export interface HolidayPlanWithUser extends HolidayPlan {
  userName: string | null;
  userSlackId: string | null;
}

const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
const isWeekend = (date: string) => weekday(date) === 0 || weekday(date) === 6;
const dayCount = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
const short = (date: string) => `${Number(date.slice(8, 10))}.${date.slice(5, 7)}`;
const label = (date: string) => `${WEEKDAYS[weekday(date)]} ${short(date)}`;

export async function getHolidayPlan(userId: string, period: string): Promise<HolidayPlan | null> {
  if (!isUuid(userId) || !isValidIsoDate(period)) return null;
  const [row] = await db
    .select()
    .from(holidayPlans)
    .where(and(eq(holidayPlans.userId, userId), eq(holidayPlans.period, period)))
    .limit(1);
  return row ?? null;
}

export async function upsertHolidayPlan(input: {
  userId: string;
  period: string;
  status: HolidayPlanStatus;
  note?: string | null;
  askedOn?: string | null;
  recheckOn?: string | null;
}): Promise<HolidayPlan> {
  if (!isUuid(input.userId)) throw new Error("userId must be a valid UUID");
  if (!isValidIsoDate(input.period)) throw new Error(`Invalid date: ${input.period}`);
  const note = input.note !== undefined ? input.note?.trim() || null : null;
  const askedOn = input.askedOn ?? null;
  const recheckOn = input.recheckOn ?? null;
  const [row] = await db
    .insert(holidayPlans)
    .values({
      userId: input.userId,
      period: input.period,
      status: input.status,
      note,
      askedOn,
      recheckOn,
    })
    .onConflictDoUpdate({
      target: [holidayPlans.userId, holidayPlans.period],
      set: {
        status: input.status,
        note,
        askedOn,
        recheckOn,
        updatedAt: new Date(),
      },
    })
    .returning();
  return row;
}

export async function listHolidayPlans(opts: { userId?: string; from?: string; to?: string } = {}): Promise<HolidayPlanWithUser[]> {
  if (opts.userId !== undefined && !isUuid(opts.userId)) return [];
  if (opts.from !== undefined && !isValidIsoDate(opts.from)) return [];
  if (opts.to !== undefined && !isValidIsoDate(opts.to)) return [];

  const conditions = [];
  if (opts.userId) conditions.push(eq(holidayPlans.userId, opts.userId));
  if (opts.from) conditions.push(gte(holidayPlans.period, opts.from));
  if (opts.to) conditions.push(lte(holidayPlans.period, opts.to));

  const query = db
    .select({
      plan: holidayPlans,
      userName: users.name,
      userSlackId: users.slackId,
    })
    .from(holidayPlans)
    .leftJoin(users, eq(users.id, holidayPlans.userId));

  const rows =
    conditions.length > 0
      ? await query.where(and(...conditions)).orderBy(asc(holidayPlans.period), asc(users.name))
      : await query.orderBy(asc(holidayPlans.period), asc(users.name));

  return rows.map((row) => ({
    ...row.plan,
    userName: row.userName,
    userSlackId: row.userSlackId,
  }));
}

export function holidayPeriods(holidays: Holiday[]): Period[] {
  const names = new Map<string, string>();
  for (const holiday of holidays) if (!names.has(holiday.date)) names.set(holiday.date, holiday.name);
  const off = (date: string, extra: Set<string> = new Set()) => isWeekend(date) || names.has(date) || extra.has(date);

  const breaks: { start: string; end: string }[] = [];
  for (const date of [...names.keys()].sort()) {
    if (isWeekend(date) || breaks.some((entry) => date >= entry.start && date <= entry.end)) continue;
    let start = date;
    while (off(addDays(start, -1))) start = addDays(start, -1);
    let end = date;
    while (off(addDays(end, 1))) end = addDays(end, 1);
    breaks.push({ start, end });
  }

  const workingBetween = (from: string, to: string) => {
    const days: string[] = [];
    for (let date = addDays(from, 1); date < to; date = addDays(date, 1)) if (!off(date)) days.push(date);
    return days;
  };

  const groups: { start: string; end: string; gaps: string[][] }[] = [];
  for (const entry of breaks) {
    const last = groups.at(-1);
    const gap = last ? workingBetween(last.end, entry.start) : [];
    if (last && gap.length <= GROUP_GAP_DAYS) {
      last.gaps.push(gap);
      last.end = entry.end;
    } else {
      groups.push({ ...entry, gaps: [] });
    }
  }

  const spanWith = (days: string[]): Bridge => {
    const extra = new Set(days);
    let offFrom = days[0];
    while (off(addDays(offFrom, -1), extra)) offFrom = addDays(offFrom, -1);
    let offTo = days.at(-1)!;
    while (off(addDays(offTo, 1), extra)) offTo = addDays(offTo, 1);
    return { days, offFrom, offTo };
  };

  const edge = (from: string, step: 1 | -1) => {
    const days: string[] = [];
    let date = addDays(from, step);
    while (!off(date) && days.length <= EDGE_BRIDGE_DAYS) {
      days.push(date);
      date = addDays(date, step);
    }
    return days.length > 0 && days.length <= EDGE_BRIDGE_DAYS ? days.sort() : null;
  };

  return groups.map((group) => {
    const bridges = group.gaps.map(spanWith);
    if (group.gaps.length > 1) bridges.push(spanWith(group.gaps.flat()));
    const before = edge(group.start, -1);
    if (before) bridges.unshift(spanWith(before));
    const after = edge(group.end, 1);
    if (after) bridges.push(spanWith(after));
    const holidaysInPeriod = [...names.entries()]
      .filter(([date]) => date >= group.start && date <= group.end)
      .map(([date, name]) => ({ date, name }));
    return { start: group.start, end: group.end, holidays: holidaysInPeriod, bridges };
  });
}

export function askBy(period: Period): string {
  const firstWorkday = period.holidays.find((holiday) => !isWeekend(holiday.date))?.date ?? period.start;
  return [firstWorkday, ...period.bridges.map((bridge) => bridge.days[0])].sort()[0];
}

export function nextAction(plan: Pick<HolidayPlan, "status" | "recheckOn"> | null, today: string, deadline: string): HolidayAction | null {
  if (today >= deadline) return null;
  if (plan === null) return today >= addDays(deadline, -ASK_DAYS_AHEAD) ? "ask" : null;
  return plan.status === "unsure" && plan.recheckOn !== null && today >= plan.recheckOn ? "reask" : null;
}

export function unsureRecheckOn(current: Pick<HolidayPlan, "status"> | null, today: string, deadline: string): string | null {
  const recheck = addDays(today, RECHECK_DAYS);
  return current?.status === "reasked" || recheck >= deadline ? null : recheck;
}

export function describePeriod(period: Period): string {
  const lines = period.holidays.map((holiday) => `• ${label(holiday.date)}: ${holiday.name}`);
  if (period.bridges.length > 0) {
    lines.push("Dni pomostowe:");
    for (const bridge of period.bridges) {
      const leave = bridge.days.length === 1 ? label(bridge.days[0]) : `${label(bridge.days[0])} - ${label(bridge.days.at(-1)!)}`;
      const cost = bridge.days.length === 1 ? "1 dzień" : `${bridge.days.length} dni`;
      lines.push(
        `• ${leave}: ${cost} urlopu → wolne ${label(bridge.offFrom)} - ${label(bridge.offTo)} (${dayCount(bridge.offFrom, bridge.offTo)} dni)`,
      );
    }
  }
  return lines.join("\n");
}

export function prompt(period: Period, action: HolidayAction): string {
  const values = {
    period: describePeriod(period),
    period_start: period.start,
    bridge_days: period.bridges.length > 0 ? `, ${routineText("holiday-check", "Bridge days")}` : "",
  };
  const opening = routineText("holiday-check", action === "ask" ? "Ask" : "Reminder", values);
  return `${opening}\n\n${routineText("holiday-check", "When they reply", values)}`;
}

export async function upcomingPeriods(today: string, days: number) {
  const result = await listPublicHolidays(
    config.holidayCalendarId,
    new Date(`${addDays(today, -LOOKBEHIND_DAYS)}T00:00:00Z`),
    new Date(`${addDays(today, days + 21)}T00:00:00Z`),
  );
  if (!result.ok) return result;
  const limit = addDays(today, days);
  return { ok: true as const, value: holidayPeriods(result.value).filter((period) => period.end >= today && period.start <= limit) };
}

export async function publicHolidayDates(from: string, to: string): Promise<Set<string> | null> {
  const result = await listPublicHolidays(config.holidayCalendarId, new Date(`${from}T00:00:00Z`), new Date(`${addDays(to, 1)}T00:00:00Z`));
  if (!result.ok) {
    log.warn(`HolidayCheck: could not read the holiday calendar: ${result.error}`);
    return null;
  }
  return new Set(result.value.map((holiday) => holiday.date));
}

export async function runHolidayCheck(today = localToday()): Promise<{ periods: string[]; asked: string[] }> {
  const periods = await upcomingPeriods(today, LOOKAHEAD_DAYS);
  if (!periods.ok) {
    log.error(`HolidayCheck: could not read the holiday calendar: ${periods.error}`);
    return { periods: [], asked: [] };
  }
  const people = (await listUsers()).filter((user) => !isSystemUser(user) && !user.banned && user.slackDmChannelId);
  const asked: string[] = [];
  for (const person of people) {
    if (!(await isEnabled(person.id, "holidays"))) continue;
    for (const period of periods.value) {
      const existing = await getHolidayPlan(person.id, period.start);
      const action = nextAction(existing, today, askBy(period));
      if (!action) continue;
      const from = [period.start, ...period.bridges.map((bridge) => bridge.offFrom)].sort()[0];
      const to = [period.end, ...period.bridges.map((bridge) => bridge.offTo)].sort().at(-1)!;
      if (action === "ask" && (await overlappingAbsences(person.id, from, to)).length > 0) {
        await upsertHolidayPlan({ userId: person.id, period: period.start, status: "planned" });
        continue;
      }
      const sent = await deliverProactive(person.id, prompt(period, action), { kind: "holiday_check" });
      if (!sent.ok) {
        log.warn(`HolidayCheck: could not ask ${person.id} about ${period.start}: ${sent.error}`);
        continue;
      }
      await upsertHolidayPlan({
        userId: person.id,
        period: period.start,
        status: action === "ask" ? "asked" : "reasked",
        askedOn: today,
      });
      asked.push(`${person.name ?? person.id}: ${period.start} (${action})`);
      break;
    }
  }
  log.info(`HolidayCheck: asked ${asked.length} person(s) about ${periods.value.length} upcoming period(s)`);
  return { periods: periods.value.map((period) => `${period.start}..${period.end}`), asked };
}
