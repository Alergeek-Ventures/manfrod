export const KANEO_REPLY_KIND = "kaneo_reply";

export const KANEO_REPLY_TOOLS: ReadonlySet<string> = new Set([
  "get-note",
  "github-board",
  "github-code",
  "github-commits",
  "github-pulls",
  "github-repositories",
  "kaneo-comment-task",
  "kaneo-create-task",
  "kaneo-get-task",
  "kaneo-list-tasks",
  "kaneo-search-tasks",
  "kaneo-update-task",
  "list-absences",
  "list-projects",
  "list-recent-notes",
  "list-team-members",
  "list-upcoming-holidays",
  "search-notes",
  "web-search",
]);

export const isKaneoReply = (kind: string | null | undefined) => kind === KANEO_REPLY_KIND;

export const refusedInKaneoReply = (kind: string | null | undefined, toolName: string) =>
  isKaneoReply(kind) && !KANEO_REPLY_TOOLS.has(toolName);

export const kaneoRefusal = (toolName: string) =>
  `Not executed: ${toolName} does not work when you answer in Kaneo. Tell the person to ask you for this on Slack.`;

export function isAnsweredTask(answeredTicket: string | null, identifier: string): boolean {
  if (!answeredTicket) return false;
  const wanted = identifier.trim().toUpperCase();
  const answered = answeredTicket.toUpperCase();
  return wanted === answered || (/^\d+$/.test(wanted) && answered.endsWith(`-${Number(wanted)}`));
}

export const ANSWERED_BY_REPLY = "Not posted: your final message in this run becomes the comment on this task. Put the text there.";
