import { z } from "zod";
import { getUser } from "../../lib/accounts.ts";
import { logger } from "../../lib/log.ts";
import { capabilityGate, openProposals } from "../../lib/self-modify-pulls.ts";
import type { OpenPull } from "../../lib/github.ts";
import { SELF_REVIEW_KIND } from "../../lib/self-review/rules.ts";
import { requestCapability } from "../../lib/tasks/capabilities.ts";
import { canManage, getTask } from "../../lib/tasks/index.ts";
import { defineManfrodTool } from "../lib/define-tool.ts";
import { conversationThread } from "../lib/run-thread.ts";
import { registerRunThread } from "../../lib/proactive.ts";
import { bindRunRecords } from "../../lib/proactive-bindings.ts";
import { claimProactivePost, releaseProactivePost } from "../../lib/proactive-limits.ts";

const log = logger("Tools.RequestCapability");

export default defineManfrodTool({
  keepSecretPlaceholders: true,
  description:
    "Ask for approval to give yourself a capability you are missing (a new tool, an integration, an API you can't reach yet) when it blocks what you were asked to do. Posts the request with Approve and Reject buttons in this conversation; only an admin can decide. Once approved you build it yourself with the self-modify subagent, and a task passed as task_id waits until the change is merged and deployed, then resumes. Before calling it, check your tool list and integrations: if a tool you have already covers it, use it; if an integration exists but is missing for this person or project or is read-only (e.g. a Linear tool that says to run /manfrod connect, a Google or GitHub account that isn't connected), give the person that setup step instead. Don't use it for one-off things you can already do with your tools, or for credentials (use request-secret). It first shows the self-modify pull requests that are still open, so you can point to one that already adds it or extend one that covers part of it.",
  inputSchema: z.object({
    title: z.string().min(1).max(100).describe("Short name of the capability, e.g. 'Read Google Sheets'"),
    description: z.string().min(1).max(2000).describe("What exactly it must do: inputs, outputs, which service or API, and limits"),
    reason: z.string().min(1).max(1000).describe("Why you need it now and what it unblocks"),
    message: z
      .string()
      .min(1)
      .max(500)
      .describe("One or two sentences for the admins in the conversation's language, explaining what you'd add and why"),
    approve_label: z.string().min(1).max(30).describe("Approve button text in the conversation's language, e.g. 'Zatwierdź'"),
    reject_label: z.string().min(1).max(30).describe("Reject button text in the conversation's language, e.g. 'Odrzuć'"),
    task_id: z.string().optional().describe("The long-running task this blocks; it is paused until the request is resolved"),
    extend_pull: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("An open self-modify pull request that covers part of this capability and should be extended instead of opening a new one"),
    checked_open_pulls: z
      .boolean()
      .optional()
      .describe("Set to true after you saw the open self-modify pull requests and none of them is about this"),
  }),
  async execute(input, ctx, runtime) {
    if (ctx.kind === SELF_REVIEW_KIND) return "Self-review can't request capabilities.";
    const thread = await conversationThread(ctx, runtime);
    if (thread.kind === "none") return `There is no Slack conversation to post the request in. ${thread.error}`;
    const { channelId } = thread;
    const threadTs = thread.kind === "thread" ? thread.threadTs : null;
    const requester = await getUser(ctx.userId);
    if (!requester) return "I don't know who is asking.";
    const task = input.task_id ? await getTask(input.task_id) : null;
    if (input.task_id && !task) return `Task ${input.task_id} not found.`;
    if (task && !(await canManage(task, ctx.userId, channelId))) return "You can only pause a task from its own thread or with its owner.";
    let pulls: OpenPull[] = [];
    try {
      pulls = await openProposals();
    } catch (error) {
      log.warn(`Tools.RequestCapability: could not list open self-modify pull requests: ${(error as Error).message}`);
    }
    const gate = capabilityGate(pulls, input.extend_pull, input.checked_open_pulls === true);
    if (!gate.ok) return gate.message;
    const description = gate.extend
      ? `${input.description}\n\nExtend the open self-modify pull request #${gate.extend.number} (${gate.extend.url}) instead of opening a new one.`
      : input.description;
    const pending = thread.kind === "pending" ? thread : null;
    const claim = pending?.run.capped
      ? await claimProactivePost({ channelId, key: pending.run.key, kind: ctx.kind, runId: pending.runId })
      : null;
    if (pending?.run.capped && !claim)
      return "Could not post the request: this person already got too many messages you started on your own today.";
    const result = await requestCapability({
      requester,
      task,
      title: input.title,
      description,
      reason: input.reason,
      message: input.message,
      approveLabel: input.approve_label,
      rejectLabel: input.reject_label,
      channelId,
      threadTs,
    });
    if (pending && result.ok && !result.elsewhere) {
      await registerRunThread(channelId, result.request.threadTs, pending.run, pending.runId);
      await bindRunRecords(pending.runId, pending.run.key, channelId, result.request.threadTs);
    } else if (pending) await releaseProactivePost(claim);
    if (!result.ok) return `Could not post the request: ${result.error}`;
    return `${result.elsewhere ? "Posted the request in the admins' channel, since no admin can approve it here." : "Posted the request here."} ${task ? `Task ${task.id} is paused until an admin decides.` : "Wait for an admin to decide."} Don't build it before it is approved.`;
  },
});
