import { flaggable, type ToolCtx } from "../../lib/agent/context.ts";
import type { Absence } from "../../lib/db/schema.ts";
import { EVENTS, sendEvent, type AbsenceRecordedData } from "../../lib/inngest/client.ts";
import { postAbsenceEscalation } from "../../lib/memory/classifier.ts";
import { absenceNote } from "./vacation.ts";

export async function followUpAbsence(
  ctx: Pick<ToolCtx, "msgCtx">,
  absence: Absence,
  outcome: "created" | "replaced" = "created",
): Promise<boolean> {
  const { userId, startDate, endDate, access, details } = absence;
  const working = absence.kind === "working_away";
  const summary = await absenceNote(userId, startDate, endDate, working, details);
  const data: AbsenceRecordedData = { userId, startDate, endDate, working, details: details || summary };
  const message = flaggable(ctx.msgCtx);
  const asked =
    message !== null &&
    (await postAbsenceEscalation({
      channelId: message.channel,
      threadTs: ctx.msgCtx.threadTs ?? message.ts,
      authorSlackId: ctx.msgCtx.slackUserId ?? undefined,
      absenceId: absence.id,
      content: summary,
      writeAccess: access,
      absence: data,
    }));
  if (asked || outcome === "created") await sendEvent(asked ? EVENTS.absenceAsked : EVENTS.absenceRecorded, data);
  return asked;
}
