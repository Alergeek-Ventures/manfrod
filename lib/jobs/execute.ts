import { getUser, systemUserId } from "../accounts.ts";
import { runWatchCheck } from "../av-sessions/check.ts";
import type { Job } from "../db/schema.ts";
import { currentSession, hasActiveSession } from "../firmowid.ts";
import { agentRuntime, type HandoffAuth } from "../inngest/runtime.ts";
import { listOfficeAccessLog } from "../kalafiornia.ts";
import { logger } from "../log.ts";
import { builtinProviders, ensureValidToken, getConnection } from "../mcp/index.ts";
import { readOnlyAccess } from "../memory/access.ts";
import { getRecurringReminder } from "../memory/reminders.ts";
import { isAbsent } from "../nudges/signals.ts";
import { isEnabled } from "../nudges/store.ts";
import { continueProactive, deliverProactive } from "../proactive.ts";
import { RECURRING_KEY_PREFIX } from "../proactive-limits.ts";
import { get as getRoutine } from "../routines.ts";
import { RERUN_NOTE, runTaskCheck, type Rerun } from "../tasks/run.ts";
import { formatLocal } from "../time.ts";

export class JobError extends Error {}

const FIRMOWID = "firmowid";
const FORGOTTEN_SESSION_MS = 2 * 3_600_000;

export async function executeJob(job: Job): Promise<void> {
  const args = job.args as Record<string, string>;
  switch (job.kind) {
    case "trigger":
      return args.recurring_reminder_id ? runRecurringReminder(args) : runOneTimeTrigger(args);
    case "skill_trigger":
      return runSkill(args.skill_name, args.user_id ?? null);
    case "firmowid_session_check":
      return runFirmowidEveningCheck(args.user_id, args.date);
    case "firmowid_morning_session_check":
      return runFirmowidMorningCheck(args.user_id, args.date);
    case "task_check":
      return runTaskCheck(args.task_id);
    case "av_session_check":
      return runWatchCheck(args.watch_id, Number(args.check));
    default:
      throw new JobError(`unknown job kind ${job.kind}`);
  }
}

async function sendProactiveOrThrow(
  userId: string,
  prompt: string,
  triggerId: string,
  options: { kind: string; key: string; capped?: boolean; attributes?: Record<string, string> },
  thread: { channelId: string; threadTs: string } | null = null,
) {
  const log = logger("TriggerWorker");
  const result = thread ? await continueProactive(userId, prompt, thread, options) : await deliverProactive(userId, prompt, options);
  if (!result.ok) {
    log.error(`TriggerWorker: failed to send trigger '${triggerId}' for user ${userId}: ${result.error}`);
    throw new JobError(result.error);
  }
  log.info(`TriggerWorker: trigger '${triggerId}' sent via Proactive for user ${userId}`);
}

async function runRecurringReminder(args: Record<string, string>) {
  await runRecurringJob(args.recurring_reminder_id, args.user_id);
}

export async function runRecurringJob(reminderId: string, userId: string, rerun: Rerun | null = null): Promise<void> {
  const log = logger("TriggerWorker");
  log.info(`TriggerWorker: executing recurring reminder '${reminderId}' for user ${userId}`);
  const reminder = await getRecurringReminder(userId, reminderId);
  if (!reminder) {
    log.warn(`TriggerWorker: recurring reminder '${reminderId}' not found, skipping`);
    return;
  }
  if (!reminder.enabled) {
    log.info(`TriggerWorker: recurring reminder '${reminder.name}' is disabled, skipping`);
    return;
  }
  const prompt = `[Recurring Reminder: ${reminder.name}]\n\n${reminder.instructions}`.trim();
  await sendProactiveOrThrow(userId, rerun ? `${prompt}${RERUN_NOTE}` : prompt, `recurring:${reminder.name}`, {
    kind: "trigger",
    key: `${RECURRING_KEY_PREFIX}${reminder.id}`,
    ...(rerun ? { capped: false } : {}),
    attributes: { recurringReminderId: reminder.id, ...(rerun ? { costLimitUsd: String(rerun.costLimitUsd) } : {}) },
  });
}

async function runOneTimeTrigger(args: Record<string, string>) {
  logger("TriggerWorker").info(`TriggerWorker: executing one-time trigger '${args.trigger_id}' for user ${args.user_id}`);
  const thread = args.dm_channel_id && args.dm_thread_ts ? { channelId: args.dm_channel_id, threadTs: args.dm_thread_ts } : null;
  await sendProactiveOrThrow(
    args.user_id,
    args.prompt,
    args.trigger_id,
    {
      kind: "trigger",
      key: `trigger:${args.trigger_id}`,
      capped: false,
      ...(args.job_reminder_id ? { attributes: { recurringReminderId: args.job_reminder_id } } : {}),
    },
    thread,
  );
}

async function skillRunnerAuth(channelId: string): Promise<HandoffAuth> {
  const id = await systemUserId("system:skill-runner", "Skill Runner", "skill-runner@system.manfrod");
  const access = await readOnlyAccess(id, channelId);
  return {
    authenticator: "manfrod",
    principalType: "service",
    principalId: id,
    attributes: {
      userId: id,
      slackUserId: "system:skill-runner",
      kind: "skill_channel",
      channelId,
      readableLevels: access.readableLevels,
      writeAccess: access.writeAccess,
    },
  };
}

export async function runSkill(skillName: string, userId: string | null, titleSource?: string): Promise<void> {
  const log = logger("SkillRunner");
  const skill = getRoutine(skillName);
  if (!skill) {
    log.error(`SkillRunner: cannot run '${skillName}': not_found`);
    throw new JobError("not_found");
  }

  if (userId === null) {
    if (!skill.channel) {
      log.error(`SkillRunner: cannot run '${skillName}': missing_channel`);
      throw new JobError("missing_channel");
    }
    await agentRuntime().sendToSlack({ channelId: skill.channel }, skill.body, {
      ...(await skillRunnerAuth(skill.channel)),
    });
    log.info(`SkillRunner: '${skillName}' started`);
    return;
  }

  const result = await deliverProactive(userId, skill.body, {
    kind: "skill_user",
    key: `skill:${skillName}`,
    titleSource: titleSource ?? `${skill.description}\n\n${skill.body}`,
    attributes: { skillName },
  });
  if (!result.ok) {
    log.error(`SkillRunner: cannot run '${skillName}': ${result.error} ${userId}`);
    throw new JobError(result.error);
  }
  log.info(`SkillRunner: '${skillName}' started for ${userId}`);
}

async function wantsFirmowidCheckin(userId: string, date: string): Promise<boolean> {
  return (await isEnabled(userId, "firmowid_checkins")) && !(await isAbsent(userId, date));
}

async function runFirmowidEveningCheck(userId: string, date: string) {
  const log = logger("FirmowidSessionCheckWorker");
  if (!(await wantsFirmowidCheckin(userId, date))) {
    log.debug(`FirmowidSessionCheckWorker: skipping ${userId}: turned off or away on ${date}`);
    return;
  }
  const connection = await getConnection(userId, FIRMOWID);
  const provider = builtinProviders().find((candidate) => candidate.id === FIRMOWID);
  if (!connection || !provider) return;
  const token = await ensureValidToken(connection);
  if (!token.ok) {
    log.debug(`FirmowidSessionCheckWorker: skipping ${userId}: ${token.error}`);
    return;
  }
  const session = await currentSession(provider.mcpUrl, token.value);
  if (!session.ok) {
    log.debug(`FirmowidSessionCheckWorker: skipping ${userId}: ${session.error}`);
    return;
  }
  const started = typeof session.value?.start_datetime === "string" ? new Date(session.value.start_datetime) : null;
  if (!started || Date.now() - started.getTime() <= FORGOTTEN_SESSION_MS) return;
  const title = typeof session.value?.title === "string" ? session.value.title : "";
  await runSkill(
    "firmowid-session-check",
    userId,
    `Sesja w Firmowidzie "${title}" trwa od ${formatLocal(started)}, może została zapomniana`,
  );
}

async function runFirmowidMorningCheck(userId: string, date: string) {
  const log = logger("FirmowidMorningSessionCheckWorker");
  if (!(await wantsFirmowidCheckin(userId, date))) {
    log.debug(`FirmowidMorningSessionCheckWorker: skipping ${userId}: turned off or away on ${date}`);
    return;
  }
  const connection = await getConnection(userId, FIRMOWID);
  const provider = builtinProviders().find((candidate) => candidate.id === FIRMOWID);
  if (!connection || !provider) return;
  const token = await ensureValidToken(connection);
  if (!token.ok) {
    log.debug(`FirmowidMorningSessionCheckWorker: skipping ${userId}: ${token.error}`);
    return;
  }
  const active = await hasActiveSession(provider.mcpUrl, token.value);
  if (!active.ok) {
    log.debug(`FirmowidMorningSessionCheckWorker: skipping ${userId}: ${active.error}`);
    return;
  }
  if (active.value) return;

  const user = await getUser(userId);
  if (!user?.name) return;
  const entries = await listOfficeAccessLog({ since: date, userName: user.name });
  if (!entries.ok) {
    log.debug(`FirmowidMorningSessionCheckWorker: skipping ${userId}: ${entries.error}`);
    return;
  }
  if (entries.value.length === 0) return;
  await runSkill("firmowid-morning-checkin", userId);
}
