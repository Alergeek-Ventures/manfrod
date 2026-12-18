import { and, eq, inArray, isNull } from "drizzle-orm";
import { getUser } from "../accounts.ts";
import { db, tables } from "../db/index.ts";
import { listUserReservations } from "../desks.ts";
import { describePeriod, upcomingPeriods } from "../holidays.ts";
import type { AbsenceRecordedData } from "../inngest/client.ts";
import { logger } from "../log.ts";
import { callTool, formatResult } from "../mcp/client.ts";
import { addDays, localToday } from "../time.ts";
import { run } from "./compose.ts";
import { describeMeetings, firmowidAccess, meetings } from "./signals.ts";
import { handled, isEnabled } from "./store.ts";
import { routineText } from "../routines.ts";

const { channelMappings, projectMemberships, projects } = tables;
const FIRMOWID_CHARS = 1500;
const MIN_RANGE_CHARS = 300;
const MAX_CHANNELS = 6;

const log = logger("Nudges.Absence");

async function projectChannels(userId: string) {
  const memberships = await db
    .select({ projectId: projectMemberships.projectId })
    .from(projectMemberships)
    .where(and(eq(projectMemberships.userId, userId), isNull(projectMemberships.removedAt)));
  if (memberships.length === 0) return [];
  return db
    .select({ id: channelMappings.slackChannelId, name: channelMappings.slackChannelName, project: projects.name })
    .from(channelMappings)
    .innerJoin(projects, eq(projects.id, channelMappings.projectId))
    .where(
      and(
        eq(channelMappings.status, "active"),
        inArray(
          channelMappings.projectId,
          memberships.map((row) => row.projectId),
        ),
      ),
    )
    .limit(MAX_CHANNELS);
}

type DateRange = { startDate: string; endDate: string };

const formatRange = ({ startDate, endDate }: DateRange) => `${startDate}..${endDate}`;

async function leaveRequests(userId: string, ranges: DateRange[]): Promise<string | null> {
  const access = await firmowidAccess(userId);
  if (!access) return null;
  const limit = Math.max(MIN_RANGE_CHARS, Math.floor(FIRMOWID_CHARS / ranges.length));
  const found: string[] = [];
  for (const range of ranges) {
    const result = await callTool(access.mcpUrl, access.token, "list_leave_requests", {
      input: { start_date: range.startDate, end_date: range.endDate },
    });
    if (!result.ok) return null;
    const text = formatResult(result.value);
    found.push(`${formatRange(range)}:\n${text.length > limit ? `${text.slice(0, limit)}…` : text}`);
  }
  return found.join("\n");
}

async function meetingsWithin(userId: string, ranges: DateRange[]) {
  const found: NonNullable<Awaited<ReturnType<typeof meetings>>> = [];
  for (const range of ranges) found.push(...((await meetings(userId, range.startDate, addDays(range.endDate, 1))) ?? []));
  return found;
}

export async function runAbsenceFollowUp(absence: AbsenceRecordedData): Promise<boolean> {
  const { userId, startDate, endDate, working, details } = absence;
  if (working) return false;
  const ranges = absence.ranges?.length ? absence.ranges : [{ startDate, endDate }];
  const person = await getUser(userId);
  const period = ranges.map(formatRange).join(", ");
  if (!person?.slackDmChannelId || endDate < localToday()) return false;
  if (!(await isEnabled(userId, "absence")) || (await handled(userId, "absence", period))) return false;
  try {
    const requests = working ? null : await leaveRequests(userId, ranges);
    const desks = (await listUserReservations(userId)).filter((row) =>
      ranges.some((range) => row.date >= range.startDate && row.date <= range.endDate),
    );
    const calendar = await meetingsWithin(userId, ranges);
    const channels = await projectChannels(userId);
    const span = Math.round((Date.parse(endDate) - Date.parse(startDate)) / 86_400_000) + 8;
    const holidays = await upcomingPeriods(addDays(startDate, -4), span);
    const nearby = holidays.ok
      ? holidays.value.filter((holiday) =>
          ranges.some((range) => holiday.end >= addDays(range.startDate, -4) && holiday.start <= addDays(range.endDate, 4)),
        )
      : [];
    const context = [
      `Absence: ${period}${ranges.length > 1 ? " (separate absences; the days in between are not part of them)" : ""}${working ? " (working away from the office, not time off)" : ""}`,
      details ? `How they described it: ${details}` : "",
      requests !== null ? `Their Firmowid leave requests for these dates:\n${requests}` : "",
      desks.length > 0 ? `Their desk bookings on those days:\n${desks.map((row) => `- ${row.date}: ${row.desk.label}`).join("\n")}` : "",
      calendar.length > 0 ? `Their meetings on those days:\n${describeMeetings(calendar)}` : "",
      channels.length > 0
        ? `Their project channels:\n${channels.map((channel) => `- <#${channel.id}> (${channel.project ?? channel.name ?? channel.id})`).join("\n")}`
        : "",
      nearby.length > 0 ? `Public holidays nearby:\n${nearby.map(describePeriod).join("\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    return await run({
      kind: "absence",
      period,
      person,
      guidance: routineText("absence-follow-up", "Message"),
      context,
      followUp: routineText("absence-follow-up", "When they reply"),
    });
  } catch (error) {
    log.error(`Nudges.Absence: failed for ${userId}: ${(error as Error).message}`);
    return false;
  }
}
