import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { db, tables } from "../db/index.ts";
import { projectGithubWeek } from "../github/activity.ts";
import { describePeriod, upcomingPeriods } from "../holidays.ts";
import { logger } from "../log.ts";
import { resolveForRead } from "../memory/access.ts";
import { listNodesByDate } from "../memory/nodes.ts";
import { channelHistory, fetchUserName, listChannels, listFullThread, post, type SlackBody } from "../slack/api.ts";
import { fromMarkdown } from "../slack/mrkdwn.ts";
import { addDays, isoWeek, localToday, zonedToUtc } from "../time.ts";
import { type TrackerActivity, trackerActivity } from "../trackers/activity.ts";
import { decide } from "./compose.ts";
import { recentOwnPosts } from "./history.ts";
import { channelSettings, markSummarized } from "./store.ts";
import { routineText } from "../routines.ts";

const { channelMappings, projects } = tables;
const MAX_NOTES = 80;
const MAX_MESSAGES = 60;
const MESSAGE_CHARS = 300;
const NOTE_CHARS = 400;
const THREAD_REPLIES = 5;
const TRACKER_LOOKBACK_DAYS = 14;
const MIN_COMPLETED_ISSUES = 2;

const log = logger("Nudges.Projects");

const clip = (text: string, limit: number) => (text.length > limit ? `${text.slice(0, limit)}…` : text.replaceAll("\n", " "));

async function internalProjectChannels() {
  const rows = await db
    .select({ channelId: channelMappings.slackChannelId, projectId: channelMappings.projectId, project: projects.name })
    .from(channelMappings)
    .innerJoin(projects, eq(projects.id, channelMappings.projectId))
    .where(and(eq(channelMappings.status, "active"), isNotNull(channelMappings.projectId), isNull(channelMappings.clientId)));
  const seen = new Set<string>();
  return rows.filter((row) => !seen.has(row.channelId) && seen.add(row.channelId));
}

export const trackerInUse = (activity: Pick<TrackerActivity, "issues">, since: Date) =>
  activity.issues.filter((issue) => issue.completedAt && new Date(issue.completedAt) >= since).length >= MIN_COMPLETED_ISSUES;

export function describeIssues(activity: Pick<TrackerActivity, "issues">, since: Date): string {
  return activity.issues
    .filter((issue) => new Date(issue.updatedAt) >= since)
    .map(
      (issue) =>
        `- ${issue.identifier} [${issue.state?.name ?? "?"}] ${issue.title} (${issue.assignee?.name ?? "unassigned"}), updated ${issue.updatedAt.slice(0, 10)}${issue.completedAt ? `, completed ${issue.completedAt.slice(0, 10)}` : ""}`,
    )
    .join("\n");
}

export function linkIssues(text: string, tracker: Pick<TrackerActivity, "key" | "issueUrlBase">): string {
  const key = tracker.key.replace(/[^A-Za-z0-9]/g, "");
  if (!key) return text;
  const identifier = new RegExp(`(?<![\\w/|-])(${key}-\\d+)(?![\\w-])(?![^<>]*>)`, "g");
  return text.replace(identifier, (match) => `<${tracker.issueUrlBase}/${match}|${match}>`);
}

async function channelActivity(channelId: string, since: string): Promise<string> {
  const oldest = String(Math.floor(zonedToUtc(since, "00:00:00").getTime() / 1000));
  const roots = ((await channelHistory(channelId, oldest)) ?? []).filter((message) => !message.bot_id && message.subtype === undefined);
  const names = new Map<string, string>();
  const name = async (message: SlackBody) => {
    const id = message.user as string | undefined;
    if (!id) return "?";
    if (!names.has(id)) names.set(id, (await fetchUserName(id)) ?? id);
    return `${names.get(id)} <@${id}>`;
  };
  const lines: string[] = [];
  for (const root of roots.slice(0, MAX_MESSAGES).reverse()) {
    lines.push(`- ${await name(root)}: ${clip(root.text ?? "", MESSAGE_CHARS)}`);
    if (Number(root.reply_count ?? 0) === 0) continue;
    const replies = ((await listFullThread(channelId, root.ts, 100)) ?? []).slice(1).filter((reply) => !reply.bot_id);
    for (const reply of replies.slice(-THREAD_REPLIES)) lines.push(`    ${await name(reply)}: ${clip(reply.text ?? "", MESSAGE_CHARS)}`);
  }
  return lines.join("\n");
}

export async function runProjectSummaries(today = localToday()): Promise<number> {
  const weekday = new Date(`${today}T00:00:00Z`).getUTCDay();
  const monday = addDays(today, -((weekday + 6) % 7));
  const period = `${today.slice(0, 4)}-W${String(isoWeek(today)).padStart(2, "0")}`;
  const member = new Set(((await listChannels()) ?? []).filter((channel) => channel.is_member).map((channel) => channel.id as string));
  const holidays = await upcomingPeriods(addDays(monday, 7), 5);
  const nextWeek =
    holidays.ok && holidays.value.length > 0 ? `Public holidays next week:\n${holidays.value.map(describePeriod).join("\n")}` : "";
  let posted = 0;
  for (const channel of await internalProjectChannels()) {
    try {
      if (!member.has(channel.channelId)) continue;
      const settings = await channelSettings(channel.channelId);
      if (!settings.summaries || settings.lastSummaryPeriod === period) continue;
      const levels = await resolveForRead("", channel.channelId);
      const weekStart = zonedToUtc(monday, "00:00:00");
      const notes = await listNodesByDate(levels, {
        since: weekStart,
        projectId: channel.projectId,
        limit: MAX_NOTES,
        order: "asc",
      });
      const activity = await channelActivity(channel.channelId, monday);
      const code = await projectGithubWeek(channel.projectId!, weekStart);
      if (notes.length === 0 && !activity && !code.commits && !code.pulls) {
        await markSummarized(channel.channelId, period);
        continue;
      }
      const lookback = new Date(Date.now() - TRACKER_LOOKBACK_DAYS * 86_400_000);
      const tracker = await trackerActivity(channel.projectId!, lookback);
      const issues = tracker && trackerInUse(tracker, lookback) ? describeIssues(tracker, weekStart) : "";
      const context = [
        `Project: ${channel.project}`,
        notes.length > 0
          ? `Notes from your memory this week:\n${notes.map((node) => `- ${node.insertedAt.toISOString().slice(0, 10)}: ${clip(node.content, NOTE_CHARS)}`).join("\n")}`
          : "",
        activity ? `Channel messages this week:\n${activity}` : "",
        issues ? `${tracker!.tracker} issues updated this week:\n${issues}` : "",
        code.commits ? `GitHub commits this week (all branches):\n${code.commits}` : "",
        code.pulls ? `GitHub pull requests updated this week:\n${code.pulls}` : "",
        nextWeek,
      ]
        .filter(Boolean)
        .join("\n\n");
      const decision = await decide({
        kind: "weekly project summary",
        audience: `the project channel <#${channel.channelId}>`,
        guidance: routineText("weekly-project-summary", "Message"),
        context,
        recentMessages: await recentOwnPosts(channel.channelId),
      });
      if (decision?.send) {
        const text = fromMarkdown(decision.message);
        const sent = await post("chat.postMessage", { channel: channel.channelId, text: tracker ? linkIssues(text, tracker) : text });
        if (!sent.ok) {
          log.warn(`Nudges.Projects: could not post to ${channel.channelId}: ${sent.error}`);
          continue;
        }
        posted += 1;
      }
      await markSummarized(channel.channelId, period);
    } catch (error) {
      log.error(`Nudges.Projects: failed for ${channel.channelId}: ${(error as Error).message}`);
    }
  }
  if (posted > 0) log.info(`Nudges.Projects: posted ${posted} project summary(ies)`);
  return posted;
}
