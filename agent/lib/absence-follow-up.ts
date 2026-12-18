import { formatAbsenceRange } from "../../lib/absences.ts";
import { flaggable, type ToolCtx } from "../../lib/agent/context.ts";
import type { Absence } from "../../lib/db/schema.ts";
import { EVENTS, sendEvent, type AbsenceRecordedData } from "../../lib/inngest/client.ts";
import { postAbsenceEscalation } from "../../lib/memory/classifier.ts";
import { absenceNote } from "./vacation.ts";

export async function followUpAbsence(
  ctx: Pick<ToolCtx, "msgCtx">,
  absences: Absence[],
  outcome: "created" | "replaced" = "created",
): Promise<boolean> {
  if (absences.length === 0) return false;
  const [{ userId, kind, access, details: described }] = absences;
  const { startDate } = absences[0];
  const { endDate } = absences.at(-1)!;
  const ranges = absences.map((row) => ({ startDate: row.startDate, endDate: row.endDate }));
  const days = ranges.map((range) => formatAbsenceRange(range.startDate, range.endDate)).join(", ");
  const details = ranges.length > 1 ? `${described} (tylko ${days})`.trim() : described;
  const working = kind === "working_away";
  if (working) return false;
  const summary = await absenceNote(userId, startDate, endDate, working, details);
  const data: AbsenceRecordedData = { userId, startDate, endDate, ranges, working, details: details || summary };
  const message = flaggable(ctx.msgCtx);
  const asked =
    message !== null &&
    (await postAbsenceEscalation({
      channelId: message.channel,
      threadTs: ctx.msgCtx.threadTs ?? message.ts,
      authorSlackId: ctx.msgCtx.slackUserId ?? undefined,
      absenceIds: absences.map((row) => row.id),
      content: summary,
      writeAccess: access,
      absence: data,
    }));
  if (asked || outcome === "created") await sendEvent(asked ? EVENTS.absenceAsked : EVENTS.absenceRecorded, data);
  return asked;
}
