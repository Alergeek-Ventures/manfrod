import { z } from "zod";
import { deleteRecurringReminder } from "../../lib/memory/reminders.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";
import { reminderNotFound } from "../lib/reminders.ts";

export default defineManfrodTool({
  deferred: true,
  description:
    "Delete a recurring reminder. All pending scheduled jobs for this reminder are cancelled, and its job records and event history are deleted too. This can't be undone; to stop it but keep them, disable it with update-recurring-reminder.",
  inputSchema: z.object({ id: z.string().describe("UUID of the recurring reminder to delete") }),
  async execute({ id }, ctx) {
    const reminder = await deleteRecurringReminder(ctx.userId, id);
    return reminder ? `Deleted recurring reminder '${reminder.name}' and cancelled all pending jobs.` : reminderNotFound(id);
  },
});
