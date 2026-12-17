import { z } from "zod";
import { absenceKindLabel, formatAbsenceRange, listAbsences } from "../../lib/absences.ts";
import { listHolidayPlans } from "../../lib/holidays.ts";
import { resolvePerson } from "../../lib/people.ts";
import { compareDates, isValidIsoDate, localToday } from "../../lib/time.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";

export default defineManfrodTool({
  description:
    "List recorded absences (vacations, sick leave, business trips, working away) visible in the current channel/DM. Optionally filter by date range and/or person, and in internal channels/DMs optionally include holiday check-in plans.",
  inputSchema: z.object({
    from: z.string().optional().describe("Start of date range ISO8601 (YYYY-MM-DD). Omit to default to today."),
    to: z.string().optional().describe("End of date range ISO8601 (YYYY-MM-DD). Omit for all upcoming absences."),
    person: z.string().optional().describe("Optional Slack ID, <@mention>, Manfrod user ID or name to filter by one person."),
    include_holiday_plans: z
      .boolean()
      .optional()
      .describe("When true in an internal channel or DM, also include recorded holiday check-in plans."),
  }),
  async execute({ from, to, person, include_holiday_plans }, ctx) {
    if (from !== undefined && !isValidIsoDate(from)) return `Invalid date: ${from}. Use YYYY-MM-DD.`;
    if (to !== undefined && !isValidIsoDate(to)) return `Invalid date: ${to}. Use YYYY-MM-DD.`;
    if (from && to && compareDates(to, from) < 0) return `Invalid date range: ${from}..${to}.`;

    let userId: string | undefined;
    if (person) {
      const match = await resolvePerson(person, { adopt: false });
      if (!match.ok) return match.message;
      userId = match.user.id;
    }

    const effectiveFrom = from ?? (to ? undefined : localToday());
    const rows = await listAbsences(ctx.readableLevels, { userId, from: effectiveFrom, to });
    const sections: string[] = [];

    if (rows.length > 0) {
      const lines = rows.map((row) => {
        const name = row.userName ?? row.userSlackId ?? row.userId;
        const range = formatAbsenceRange(row.startDate, row.endDate);
        const kind = absenceKindLabel(row.kind);
        return `- ${name}: ${range} (${kind}${row.details ? ` — ${row.details}` : ""})`;
      });
      sections.push(lines.join("\n"));
    }

    if (include_holiday_plans && ctx.readableLevels.includes("internal")) {
      const plans = await listHolidayPlans({ userId, from: effectiveFrom, to });
      if (plans.length > 0) {
        const planLines = plans.map((plan) => {
          const name = plan.userName ?? plan.userSlackId ?? plan.userId;
          return `- ${name} (${plan.period}): ${plan.status}${plan.note ? ` — ${plan.note}` : ""}`;
        });
        sections.push(`Holiday plans:\n${planLines.join("\n")}`);
      }
    }

    if (sections.length === 0) return "No absences found for that query.";
    return sections.join("\n\n");
  },
});
