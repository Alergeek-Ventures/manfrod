import { z } from "zod";
import { absenceKindLabel, deleteAbsences, formatAbsenceRange } from "../../lib/absences.ts";
import { flaggable } from "../../lib/agent/context.ts";
import { settleMessage } from "../../lib/memory/pending.ts";
import { compareDates, isValidIsoDate } from "../../lib/time.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";

export default defineManfrodTool({
  deferred: true,
  description:
    "Delete the user's own recorded absence when they call it off entirely (they will be in the office after all, the trip is cancelled). Removes every absence of theirs overlapping the given dates, clears matching leave entries in office presence, and refreshes desk plans. When only the dates or details change, use report-vacation with correction: true instead.",
  inputSchema: z.object({
    start_date: z.string().describe("First day of the cancelled absence, ISO8601 (YYYY-MM-DD)"),
    end_date: z.string().optional().describe("Last day of the cancelled absence, ISO8601 (YYYY-MM-DD). Omit for a single day."),
  }),
  async execute({ start_date, end_date }, ctx) {
    const endDate = end_date ?? start_date;
    if (!isValidIsoDate(start_date) || !isValidIsoDate(endDate) || compareDates(endDate, start_date) < 0) {
      return `Invalid dates: ${start_date}..${endDate}. Use YYYY-MM-DD with end_date >= start_date.`;
    }
    const { deleted, refreshedPlans } = await deleteAbsences(ctx.userId, start_date, endDate);
    if (deleted.length === 0) return `Brak zapisanej nieobecności w ${start_date}..${endDate}, nic nie usunięto.`;
    const message = flaggable(ctx.msgCtx);
    if (message) {
      await settleMessage(message.channel, message.ts);
    }
    const summary = deleted
      .map((row) => {
        const readable = row.access.some((level) => ctx.readableLevels.includes(level));
        const detail = readable && row.details ? ` — ${row.details}` : "";
        return `${formatAbsenceRange(row.startDate, row.endDate)} (${absenceKindLabel(row.kind)}${detail})`;
      })
      .join("; ");
    const plans = refreshedPlans.length > 0 ? `\nUpdated the posted desk plan for ${refreshedPlans.join(", ")}.` : "";
    return `Usunięto nieobecność: ${summary}${plans}`;
  },
});
