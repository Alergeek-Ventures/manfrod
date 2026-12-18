import { z } from "zod";
import { getUser, isAdmin, isSystemUser, listUsers } from "../../lib/accounts.ts";
import { absenceKindLabel, formatAbsenceRange, overlappingAbsences, upsertAbsence } from "../../lib/absences.ts";
import { flaggable } from "../../lib/agent/context.ts";
import { EVENTS, sendEvent } from "../../lib/inngest/client.ts";
import { isPrivate } from "../../lib/memory/access.ts";
import { settleMessage } from "../../lib/memory/pending.ts";
import { foldName } from "../../lib/names.ts";
import { resolvePerson } from "../../lib/people.ts";
import { compareDates, isValidIsoDate, withWeekday } from "../../lib/time.ts";
import { followUpAbsence } from "../lib/absence-follow-up.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";

const SELF_REFERENCES = new Set(["ja", "me", "self"]);

interface TargetPerson {
  id: string;
  name: string | null;
  isSelf: boolean;
}

function formatOverlaps(recorded: Awaited<ReturnType<typeof overlappingAbsences>>, readableLevels: readonly string[]): string[] {
  return recorded.map((row) => {
    const readable = row.access.some((level) => readableLevels.includes(level));
    const kind = absenceKindLabel(row.kind);
    const detail = readable && row.details ? `: ${row.details}` : "";
    return `${withWeekday(row.startDate)}..${withWeekday(row.endDate)} (${kind}${detail})`;
  });
}

export default defineManfrodTool({
  keepSecretPlaceholders: true,
  description:
    "Record a planned absence or work away from the office immediately: time off (vacation, day off, sick leave) or work away from the office (business trip, delegation, client visit, remote work from elsewhere). Automatically releases overlapping desk reservations and refreshes desk plans, and proposes sharing time off with clients when appropriate (working away stays team-internal). Omit people to record for the caller alone; in team channels and internal DMs, pass people to record for a colleague or a group in one call (include the caller too when they are part of the group). Call whenever someone mentions an absence or business trip — do NOT ask about client visibility and do NOT duplicate it with create-note. Pass correction: true to replace an existing overlapping record (for another person, only admins may overwrite). Never use it for a cancelled absence — use cancel-vacation for that.",
  inputSchema: z.object({
    start_date: z.string().describe("Start date ISO8601 (YYYY-MM-DD)"),
    end_date: z.string().describe("End date ISO8601 (YYYY-MM-DD)"),
    working: z
      .boolean()
      .optional()
      .describe(
        "true when the person keeps working, just not from the office (business trip, delegation, client visit, conference, remote work from elsewhere). Omit or false for time off.",
      ),
    details: z
      .string()
      .optional()
      .describe(
        "What it is, in the team's internal language from [Language], with names spelled exactly as the person wrote them, e.g. 'delegacja do Krakowa', 'wyjazd do klienta Scape w Sztokholmie', 'L4', 'urlop w Grecji'.",
      ),
    people: z
      .array(z.string().min(1))
      .min(1)
      .max(20)
      .optional()
      .describe(
        "Team members who are away (names, Slack IDs, <@mentions>, or emails). Omit for the caller alone; include everyone when reporting for a group or another teammate (team channels and internal DMs only).",
      ),
    correction: z
      .boolean()
      .optional()
      .describe("true when correcting an already recorded absence (its dates or details), not just mentioning it again"),
  }),
  async execute({ start_date, end_date, working, details, people, correction }, ctx) {
    if (!isValidIsoDate(start_date) || !isValidIsoDate(end_date) || compareDates(end_date, start_date) < 0) {
      return `Invalid dates: ${start_date}..${end_date}. Use YYYY-MM-DD with end_date >= start_date.`;
    }

    let targets: TargetPerson[] = [{ id: ctx.userId, name: null, isSelf: true }];
    let callerIsAdmin = false;

    if (people && people.length > 0) {
      if (!ctx.readableLevels.includes("internal")) {
        return "Zapisywanie nieobecności innych osób działa tylko na kanałach zespołu i w DM-ach z zespołu.";
      }
      const everyone = await listUsers();
      const caller = everyone.find((user) => user.id === ctx.userId) ?? (await getUser(ctx.userId));
      callerIsAdmin = isAdmin(caller);
      const resolved: TargetPerson[] = [];
      const seen = new Set<string>();
      const problems: string[] = [];

      for (const reference of people) {
        if (SELF_REFERENCES.has(foldName(reference))) {
          if (!seen.has(ctx.userId)) {
            seen.add(ctx.userId);
            resolved.push({ id: ctx.userId, name: caller?.name ?? caller?.slackId ?? null, isSelf: true });
          }
          continue;
        }
        const match = await resolvePerson(reference, { everyone });
        if (!match.ok) {
          problems.push(match.message);
          continue;
        }
        if (match.user.banned || isSystemUser(match.user)) {
          problems.push(`nie mogę zapisać nieobecności dla "${reference}"`);
          continue;
        }
        if (!seen.has(match.user.id)) {
          seen.add(match.user.id);
          resolved.push({
            id: match.user.id,
            name: match.user.name ?? match.user.slackId,
            isSelf: match.user.id === ctx.userId,
          });
        }
      }

      if (problems.length > 0) {
        return `Nothing saved: ${problems.join("; ")}. Use full names or Slack IDs from list-team-members.`;
      }
      targets = resolved;
    }

    const isWorking = working === true;
    const kind = isWorking ? "working_away" : "off";
    const detailsText = details?.trim() ?? "";
    const fromDm = isPrivate(ctx.writeAccess);
    const selfAccess = fromDm ? ["internal"] : ctx.writeAccess.length > 0 ? ctx.writeAccess : ["internal"];
    const range = formatAbsenceRange(start_date, end_date);
    const message = flaggable(ctx.msgCtx);

    if (targets.length === 1 && targets[0].isSelf) {
      if (correction !== true) {
        const recorded = await overlappingAbsences(ctx.userId, start_date, end_date);
        if (recorded.length > 0) {
          const lines = formatOverlaps(recorded, ctx.readableLevels).map((line) => `- ${line}`);
          return `Nothing saved yet. Already recorded for ${withWeekday(start_date)}..${withWeekday(end_date)}:\n${lines.join("\n")}\nIf this is the same absence (weekends and holidays in between do not matter), tell them you already have it. If it changes the dates or what it is, call report-vacation again with correction: true.`;
        }
      }

      try {
        const { absence, outcome, freedDesks } = await upsertAbsence({
          userId: ctx.userId,
          startDate: start_date,
          endDate: end_date,
          kind,
          details: detailsText,
          access: selfAccess,
          source: "tool",
        });

        if (message) {
          await settleMessage(message.channel, message.ts);
        }
        const asked = await followUpAbsence(ctx, [absence], outcome);

        const freed = freedDesks.length > 0 ? ` Zwolniłem rezerwacje biurek: ${freedDesks.join(", ")}.` : "";
        const escalated = asked ? " Zapytałem w wątku o udostępnienie klientom." : "";
        const shared =
          !isWorking && outcome === "replaced" && absence.access.some((level) => level.startsWith("external/"))
            ? " Ta nieobecność była już udostępniona klientom, więc poprawione daty i szczegóły też są dla nich widoczne."
            : "";
        if (isWorking) {
          return `Zapisałem pracę poza biurem: ${range}${detailsText ? ` (${detailsText})` : ""}.${freed}`;
        }
        return `Zapisałem nieobecność: ${range} (${absenceKindLabel(kind)}${detailsText ? ` — ${detailsText}` : ""}).${freed}${escalated}${shared}`;
      } catch (error) {
        return `Błąd zapisu: ${(error as Error).message}`;
      }
    }

    const savedLines: string[] = [];
    const skippedLines: string[] = [];
    const errorLines: string[] = [];
    let askedSelf = false;

    for (const target of targets) {
      const who = target.name ?? target.id;
      const recorded = await overlappingAbsences(target.id, start_date, end_date);
      const canReplace = correction === true && (target.isSelf || callerIsAdmin);
      if (recorded.length > 0 && !canReplace) {
        const existing = formatOverlaps(recorded, ctx.readableLevels).join("; ");
        if (!target.isSelf && correction === true && !callerIsAdmin) {
          skippedLines.push(`- ${who}: ma już zapisane (${existing}); tylko ta osoba lub admin może zmienić istniejący wpis.`);
        } else {
          skippedLines.push(`- ${who}: już zapisane (${existing})${target.isSelf ? " — użyj correction: true, żeby zmienić" : ""}.`);
        }
        continue;
      }

      try {
        const { absence, outcome, freedDesks } = await upsertAbsence({
          userId: target.id,
          startDate: start_date,
          endDate: end_date,
          kind,
          details: detailsText,
          access: target.isSelf ? selfAccess : ["internal"],
          source: "tool",
        });

        let extra = freedDesks.length > 0 ? ` (zwolnione biurka: ${freedDesks.join(", ")})` : "";
        if (target.isSelf) {
          const asked = await followUpAbsence(ctx, [absence], outcome);
          if (asked) askedSelf = true;
          if (!isWorking && outcome === "replaced" && absence.access.some((level) => level.startsWith("external/"))) {
            extra += " (już udostępniona klientom — poprawione daty i szczegóły też są dla nich widoczne)";
          }
        } else if (!isWorking && outcome === "created") {
          await sendEvent(EVENTS.absenceRecorded, {
            userId: target.id,
            startDate: start_date,
            endDate: end_date,
            ranges: [{ startDate: start_date, endDate: end_date }],
            working: false,
            details: detailsText,
          });
        }
        savedLines.push(`- ${who}${extra}`);
      } catch (error) {
        errorLines.push(`- ${who}: błąd zapisu (${(error as Error).message})`);
      }
    }

    if (savedLines.length > 0 && message) {
      await settleMessage(message.channel, message.ts);
    }

    const parts: string[] = [];
    if (savedLines.length > 0) {
      const heading = isWorking
        ? `Zapisałem pracę poza biurem (${range}${detailsText ? ` — ${detailsText}` : ""}) dla:`
        : `Zapisałem nieobecność (${range}, ${absenceKindLabel(kind)}${detailsText ? ` — ${detailsText}` : ""}) dla:`;
      parts.push(
        `${heading}\n${savedLines.join("\n")}${askedSelf ? "\nZapytałem w wątku o udostępnienie Twojej nieobecności klientom." : ""}`,
      );
    }
    if (skippedLines.length > 0) {
      parts.push(`Pominięto (nakładające się wpisy):\n${skippedLines.join("\n")}`);
    }
    if (errorLines.length > 0) {
      parts.push(`Błędy:\n${errorLines.join("\n")}`);
    }
    return parts.join("\n\n");
  },
});
