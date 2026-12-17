const JOB_PRIVATE_TOOLS: ReadonlySet<string> = new Set([
  "propose-job",
  "update-job-proposal",
  "upsert-job-record",
  "log-job-event",
  "list-job-events",
]);

const JOB_SETUP_TOOLS: ReadonlySet<string> = new Set([
  "create-task",
  "create-recurring-reminder",
  "update-recurring-reminder",
  "delete-recurring-reminder",
  "list-recurring-reminders",
]);

export const hasPrivateJobData = (toolName: string) => JOB_PRIVATE_TOOLS.has(toolName);

export const hidesProgressDetails = (toolName: string) => JOB_PRIVATE_TOOLS.has(toolName) || JOB_SETUP_TOOLS.has(toolName);

export const isDirectMessage = (channelId: string | null) => channelId?.startsWith("D") ?? false;

export const privateNote = (channelId: string | null) =>
  !channelId || isDirectMessage(channelId)
    ? ""
    : "\n(Private to the person you act for. Other people read this channel, so don't repeat or hint at any of this in your reply, a card or another message; if the person wants to talk about the details, offer to continue in a direct message.)";
