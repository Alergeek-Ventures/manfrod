import { z } from "zod";
import { absenceKindLabel, formatAbsenceRange, overlappingAbsences, upsertAbsence } from "../../lib/absences.ts";
import { flaggable } from "../../lib/agent/context.ts";
import { isPrivate } from "../../lib/memory/access.ts";
import { settleMessage } from "../../lib/memory/pending.ts";
import { compareDates, isValidIsoDate, withWeekday } from "../../lib/time.ts";
import { followUpAbsence } from "../lib/absence-follow-up.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";

export default defineManfrodTool({
  keepSecretPlaceholders: true,
  description:
    "Record a planned absence from the office immediately: time off (vacation, day off, sick leave) or work away from the office (business trip, client visit, remote work from elsewhere). Automatically releases overlapping desk reservations and refreshes desk plans, and proposes sharing with clients when appropriate. Call whenever the user mentions being absent — do NOT ask the user about client visibility. When someone corrects an absence that is already recorded, call it again with the corrected dates and details and correction: true: it replaces the old record. When something is already recorded in that period, it saves nothing and shows it to you so you can tell whether it is the same absence. Never use it to record that an absence was called off — use cancel-vacation for that.",
  inputSchema: z.object({
    start_date: z.string().describe("Start date ISO8601 (YYYY-MM-DD)"),
    end_date: z.string().describe("End date ISO8601 (YYYY-MM-DD)"),
    working: z
      .boolean()
      .optional()
      .describe(
        "true when the person keeps working, just not from the office (business trip, client visit, conference, remote work from elsewhere). Omit or false for time off.",
      ),
    details: z
      .string()
      .optional()
      .describe(
        "What it is, in the team's internal language from [Language], with names spelled exactly as the person wrote them, e.g. 'wyjazd do klienta Scape w Sztokholmie', 'L4', 'urlop w Grecji'.",
      ),
    correction: z
      .boolean()
      .optional()
      .describe("true when the person is correcting an absence already recorded (its dates or what it is), not just mentioning it again"),
  }),
  async execute({ start_date, end_date, working, details, correction }, ctx) {
    if (!isValidIsoDate(start_date) || !isValidIsoDate(end_date) || compareDates(end_date, start_date) < 0) {
      return `Invalid dates: ${start_date}..${end_date}. Use YYYY-MM-DD with end_date >= start_date.`;
    }
    if (correction !== true) {
      const recorded = await overlappingAbsences(ctx.userId, start_date, end_date);
      if (recorded.length > 0) {
        const lines = recorded.map((row) => {
          const readable = row.access.some((level) => ctx.readableLevels.includes(level));
          const kind = absenceKindLabel(row.kind);
          const detail = readable && row.details ? `: ${row.details}` : "";
          return `- ${withWeekday(row.startDate)}..${withWeekday(row.endDate)} (${kind}${detail})`;
        });
        return `Nothing saved yet. Already recorded for ${withWeekday(start_date)}..${withWeekday(end_date)}:\n${lines.join("\n")}\nIf this is the same absence (weekends and holidays in between do not matter), tell them you already have it. If it changes the dates or what it is, call report-vacation again with correction: true.`;
      }
    }

    const isWorking = working === true;
    const kind = isWorking ? "working_away" : "off";
    const detailsText = details?.trim() ?? "";
    const fromDm = isPrivate(ctx.writeAccess);
    const access = fromDm ? ["internal"] : ctx.writeAccess.length > 0 ? ctx.writeAccess : ["internal"];

    try {
      const { absence, outcome, freedDesks } = await upsertAbsence({
        userId: ctx.userId,
        startDate: start_date,
        endDate: end_date,
        kind,
        details: detailsText,
        access,
        source: "tool",
      });

      const message = flaggable(ctx.msgCtx);
      if (message) {
        await settleMessage(message.channel, message.ts);
      }
      const asked = await followUpAbsence(ctx, [absence], outcome);

      const range = formatAbsenceRange(start_date, end_date);
      const freed = freedDesks.length > 0 ? ` Zwolniłem rezerwacje biurek: ${freedDesks.join(", ")}.` : "";
      const escalated = asked ? " Zapytałem w wątku o udostępnienie klientom." : "";
      const shared =
        outcome === "replaced" && absence.access.some((level) => level.startsWith("external/"))
          ? " Ta nieobecność była już udostępniona klientom, więc poprawione daty i szczegóły też są dla nich widoczne."
          : "";
      return `Zapisałem nieobecność: ${range} (${absenceKindLabel(kind)}${detailsText ? ` — ${detailsText}` : ""}).${freed}${escalated}${shared}`;
    } catch (error) {
      return `Błąd zapisu: ${(error as Error).message}`;
    }
  },
});
