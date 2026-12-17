import { z } from "zod";
import { addLeave, formatAbsenceRange, overlappingAbsences } from "../../lib/absences.ts";
import { getUser, isAdmin } from "../../lib/accounts.ts";
import { cancelReservationsForDate } from "../../lib/desks.ts";
import { clearPresence, setPresence } from "../../lib/office/presence.ts";
import { resolvePerson } from "../../lib/people.ts";
import { isValidIsoDate, localToday, withWeekday } from "../../lib/time.ts";
import { followUpAbsence } from "../lib/absence-follow-up.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";
import { refreshNote } from "../lib/desk-plan.ts";

const STATUS_LABEL = { office: "w biurze", remote: "zdalnie", leave: "nieobecny/a" };

async function remainingAbsenceWarning(userId: string, who: string, sortedDays: string[]): Promise<string> {
  if (sortedDays.length === 0) return "";
  const overlapping = await overlappingAbsences(userId, sortedDays[0], sortedDays.at(-1)!);
  const matched = overlapping.filter((row) => sortedDays.some((day) => day >= row.startDate && day <= row.endDate));
  if (matched.length === 0) return "";
  const list = matched.map((row) => formatAbsenceRange(row.startDate, row.endDate)).join(", ");
  return ` Note: ${who} still has recorded absence(s) covering those dates (${list}); use cancel-vacation if the absence was called off.`;
}

export default defineManfrodTool({
  description:
    'Record that someone will or won\'t be in the office on given days: in the office, remote, or away (leave). Use whenever a person says it ("jutro zdalnie", "w czwartek będę w biurze", "w piątek mnie nie ma"); it feeds the office headcount and desk plans. status leave also records the days not yet covered by time off as an absence and, for the caller, asks in the thread about sharing it with clients; status clear removes an earlier statement. Without person it is the caller; setting it for someone else is admin-only.',
  inputSchema: z.object({
    dates: z.array(z.string()).min(1).max(31).describe("ISO dates (YYYY-MM-DD), resolved from relative ones against [Current Context]"),
    status: z.enum(["office", "remote", "leave", "clear"]),
    note: z.string().max(200).optional().describe("Short note in the person's words, e.g. 'od 12', 'u klienta'"),
    person: z.string().optional().describe("Slack ID, <@mention>, Manfrod user ID or name; omit for the caller"),
  }),
  label: { start: ({ status }) => `Set office presence: ${status}` },
  async execute({ dates, status, note, person }, ctx) {
    if (!ctx.readableLevels.includes("internal")) return "Office presence is only available in team channels and DMs.";
    const invalid = dates.filter((date) => !isValidIsoDate(date));
    if (invalid.length > 0) return `Invalid dates: ${invalid.join(", ")}. Use YYYY-MM-DD.`;
    const caller = await getUser(ctx.userId);
    if (!caller) return "I don't know who you are, nothing saved.";
    let target = caller;
    if (person) {
      const admin = isAdmin(caller);
      const match = await resolvePerson(person, { adopt: admin });
      if (!admin && (!match.ok || match.user.id !== caller.id))
        return "Only admins can set office presence for someone else; ask that person to tell me themselves.";
      if (!match.ok) return `Nothing saved: ${match.message}.`;
      target = match.user;
    }
    const days = [...new Set(dates)].sort();
    const who = target.name ?? target.slackId;
    if (status === "clear") {
      const cleared = await Promise.all(days.map((date) => clearPresence(target.id, date)));
      const removed = days.filter((_, index) => cleared[index]);
      const warning = await remainingAbsenceWarning(target.id, who, days);
      return removed.length > 0
        ? `Removed ${who}'s statement for ${removed.map(withWeekday).join(", ")}; it will be predicted again.${warning}${await refreshNote(removed)}`
        : `${who} had no statement for those days.${warning}`;
    }
    const trimmedNote = note?.trim() || null;
    await Promise.all(days.map((date) => setPresence(target.id, date, status, "chat", trimmedNote)));
    let asked = false;
    if (status === "leave") {
      const added = await addLeave({ userId: target.id, dates: days, details: trimmedNote ?? "", source: "office_presence" });
      if (target.id === caller.id) {
        for (const absence of added.filter((row) => row.endDate >= localToday())) {
          asked = (await followUpAbsence(ctx, absence)) || asked;
        }
      }
    }
    const freed =
      status === "office"
        ? []
        : (
            await Promise.all(
              days.map(async (date) => (await cancelReservationsForDate(target.id, date)).map((label) => `${label} (${date})`)),
            )
          ).flat();
    const released = freed.length > 0 ? ` Released their desk reservations: ${freed.join(", ")}.` : "";
    const warning = status === "office" ? await remainingAbsenceWarning(target.id, who, days) : "";
    const sharing = asked ? " Asked in the thread whether to share it with clients; don't ask again." : "";
    return `Saved: ${who} ${STATUS_LABEL[status]} on ${days.map(withWeekday).join(", ")}.${released}${warning}${sharing}${await refreshNote(days)}`;
  },
});
