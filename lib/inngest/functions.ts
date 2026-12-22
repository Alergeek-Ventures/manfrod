import { NonRetriableError } from "inngest";
import { config } from "../config.ts";
import { runRecent } from "../analytics/rollup.ts";
import { pruneWatches, reviveWatches } from "../av-sessions/index.ts";
import { deleteLogsOlderThan, deleteOlderThan } from "../events/store.ts";
import { executeJob, JobError } from "../jobs/execute.ts";
import { completeJob, dispatchUndispatched, failJob, getJob, markExecuting, pruneJobs } from "../jobs/index.ts";
import { logger } from "../log.ts";
import { giveUpOnToken, handleTokenFailure, retryToken, TOKEN_RETRY_DELAYS } from "../mcp/health.ts";
import { awaitsReconnect, ensureValidToken, listAllConnectionsWithProvider } from "../mcp/index.ts";
import { flush, staleKeys } from "../memory/buffer.ts";
import { extractSession } from "../memory/extractor.ts";
import { sweep } from "../memory/pending.ts";
import { processAllBuckets, reviewProcessedGraph } from "../memory/retrospector.ts";
import { deleteCommitsBefore } from "../github/store.ts";
import { backfillRepository, COMMIT_RETENTION_DAYS, completePush, pendingBackfills, syncAll, syncInstallation } from "../github/sync.ts";
import { runHolidayCheck } from "../holidays.ts";
import { claimBatch, pruneKaneoEvents } from "../kaneo/events.ts";
import { collectReply, giveUp, startReply } from "../kaneo/reply.ts";
import { syncKaneo } from "../kaneo/sync.ts";
import { runDeskPlan, runDeskPlanHeadsUp } from "../office/plan-cron.ts";
import { deleteSandboxFilesOlderThan } from "../sandbox-files.ts";
import { runRehearsals } from "../rehearsal/index.ts";
import { clearTranscriptsOlderThan } from "../rehearsal/store.ts";
import { detectLive, runPull, sweepAutoMerge } from "../self-modify-merge/index.ts";
import { MAX_ATTEMPTS } from "../self-modify-merge/store.ts";
import { cleanUpClosedPulls } from "../self-modify-pulls.ts";
import { deliverProactive } from "../proactive.ts";
import { prunePendingBindings } from "../proactive-bindings.ts";
import { pruneProactivePosts } from "../proactive-limits.ts";
import { runCycle as selfReviewCycle, runMorning as selfReviewMorning } from "../self-review/index.ts";
import { CYCLE_CRONS as SELF_REVIEW_CRONS } from "../self-review/rules.ts";
import { scheduleCronSkills, scheduleFirmowidEvening, scheduleFirmowidMorning, scheduleReminders } from "../schedulers.ts";
import { refresh as refreshGitleaks } from "../security/gitleaks.ts";
import { runAbsenceFollowUp } from "../nudges/absence.ts";
import { runEveningHours } from "../nudges/hours.ts";
import { runProjectSummaries } from "../nudges/projects.ts";
import { runWorkStartNudges } from "../nudges/waiting.ts";
import { runWeeklyWrapUps } from "../nudges/weekly.ts";
import { scheduleMissingChecks } from "../tasks/index.ts";
import { startCapabilityBuild, syncCapabilityRequests } from "../tasks/capabilities.ts";
import { deliverWelcome } from "../welcome/index.ts";
import {
  EVENTS,
  inngest,
  ROOT_THREAD_KEY,
  type AbsenceRecordedData,
  type BufferPushedData,
  type GithubInstallationChangedData,
  type GithubPushTruncatedData,
  type JobScheduledData,
  type KaneoEventReceivedData,
  type McpTokenUnavailableData,
  type SelfModifyPullChangedData,
  type SessionActivityData,
  type WelcomeRequestedData,
} from "./client.ts";

const tz = (cron: string) => `TZ=Europe/Warsaw ${cron}`;

const cronFunctions = new Set<unknown>();

const cronFunction = (id: string, cron: string | string[], run: () => Promise<unknown>) => {
  const triggers = (Array.isArray(cron) ? cron : [cron]).map((entry) => ({ cron: tz(entry) }));
  const fn = inngest.createFunction({ id, triggers, retries: 2, concurrency: 1 }, async ({ step }) =>
    step.run(id, async () => (await run()) ?? null),
  );
  cronFunctions.add(fn);
  return fn;
};

const runJob = inngest.createFunction(
  {
    id: "run-job",
    triggers: [{ event: EVENTS.jobScheduled }],
    retries: 2,
    idempotency: "event.data.jobId",
    cancelOn: [{ event: EVENTS.jobCancelled, match: "data.jobId" }],
  },
  async ({ event, step, attempt }) => {
    const { jobId, label } = event.data as JobScheduledData;
    const named = (id: string, name: string) => (label ? { id, name: `${name}: ${label}` } : id);
    const scheduledAt = await step.run(named("load", "load"), async () => (await getJob(jobId))?.scheduledAt.toISOString() ?? null);
    if (!scheduledAt) return { skipped: "missing", jobId, label };
    await step.sleepUntil(named("wait-until-due", `wait until ${scheduledAt}`), scheduledAt);

    return step.run(named("execute", "execute"), async () => {
      const job = await markExecuting(jobId);
      if (!job) return { skipped: "not_scheduled", jobId, label };
      try {
        await executeJob(job);
        await completeJob(jobId);
        return { done: true, jobId, kind: job.kind, label };
      } catch (error) {
        const final = error instanceof JobError || attempt >= 2;
        await failJob(jobId, error, final);
        if (error instanceof JobError) throw new NonRetriableError(error.message);
        throw error;
      }
    });
  },
);

const proactiveSend = inngest.createFunction(
  { id: "proactive-send", triggers: [{ event: EVENTS.proactiveRequested }], retries: 2 },
  async ({ event, step }) =>
    step.run("deliver", async () => {
      const { userId, prompt } = event.data as { userId: string; prompt: string };
      const result = await deliverProactive(userId, prompt);
      if (!result.ok) throw new NonRetriableError(result.error);
      return null;
    }),
);

async function absenceFollowUpStep(data: AbsenceRecordedData) {
  return { userId: data.userId, period: `${data.startDate}..${data.endDate}`, sent: await runAbsenceFollowUp(data) };
}

const absenceFollowUp = inngest.createFunction(
  {
    id: "absence-follow-up",
    triggers: [{ event: EVENTS.absenceRecorded }],
    retries: 1,
    debounce: { key: "event.data.userId", period: "2m" },
  },
  async ({ event, step }) => step.run("follow-up", () => absenceFollowUpStep(event.data as AbsenceRecordedData)),
);

const absenceSharedFollowUp = inngest.createFunction(
  { id: "absence-shared-follow-up", triggers: [{ event: EVENTS.absenceShared }], retries: 1 },
  async ({ event, step }) => step.run("follow-up", () => absenceFollowUpStep(event.data as AbsenceRecordedData)),
);

const absenceUnansweredFollowUp = inngest.createFunction(
  { id: "absence-unanswered-follow-up", triggers: [{ event: EVENTS.absenceAsked }], retries: 1 },
  async ({ event, step }) => {
    await step.sleep("wait-for-sharing-choice", "30m");
    return step.run("follow-up", () => absenceFollowUpStep(event.data as AbsenceRecordedData));
  },
);

const welcomeNewMember = inngest.createFunction(
  { id: "welcome-new-member", triggers: [{ event: EVENTS.welcomeRequested }], retries: 1, idempotency: "event.data.claimKey" },
  async ({ event, step }) => {
    const data = event.data as WelcomeRequestedData;
    await step.sleep("wait-before-welcome", `${data.delayMinutes}m`);
    return step.run("welcome", () => deliverWelcome(data));
  },
);

const capabilityBuild = inngest.createFunction(
  { id: "capability-build", triggers: [{ event: EVENTS.capabilityApproved }], retries: 1, idempotency: "event.data.requestId" },
  async ({ event, step }) =>
    step.run("start", async () => {
      const { requestId } = event.data as { requestId: string };
      return { requestId, started: await startCapabilityBuild(requestId) };
    }),
);

const selfModifyAutoMerge = inngest.createFunction(
  {
    id: "self-modify-auto-merge",
    triggers: [{ event: EVENTS.selfModifyPullChanged }],
    debounce: { key: "event.data.pullNumber", period: "15s" },
    concurrency: 1,
    retries: 2,
  },
  async ({ event, step }) => {
    const { pullNumber, source } = event.data as SelfModifyPullChangedData;
    let run = await step.run("evaluate", () => runPull(pullNumber, source));
    for (let round = 1; run.next && round <= MAX_ATTEMPTS + 1; round += 1) {
      await step.sleepUntil(`wait-${round}`, run.next);
      run = await step.run(`evaluate-${round}`, () => runPull(pullNumber, source));
    }
    return run;
  },
);
cronFunctions.add(selfModifyAutoMerge);

const KANEO_CHECKS = [...Array(12).fill("5s"), ...Array(12).fill("15s"), ...Array(32).fill("30s")] as string[];
const KANEO_BATCHES_PER_RUN = 5;

const kaneoReply = inngest.createFunction(
  {
    id: "kaneo-reply",
    triggers: [{ event: EVENTS.kaneoEventReceived }],
    debounce: { key: "event.data.taskId", period: "5s" },
    concurrency: { key: "event.data.taskId", limit: 1 },
    retries: 3,
  },
  async ({ event, step }) => {
    const { taskId } = event.data as KaneoEventReceivedData;
    const batches: string[] = [];
    for (let round = 1; round <= KANEO_BATCHES_PER_RUN; round += 1) {
      const batchId = await step.run(`claim-${round}`, () => claimBatch(taskId));
      if (!batchId) break;
      batches.push(batchId);
      const sessionId = await step.run(`start-${round}`, () => startReply(batchId));
      if (!sessionId) continue;
      let finished = false;
      for (const [index, delay] of KANEO_CHECKS.entries()) {
        await step.sleep(`wait-${round}-${index + 1}`, delay);
        finished = await step.run(`collect-${round}-${index + 1}`, () => collectReply(batchId, sessionId));
        if (finished) break;
      }
      if (!finished) await step.run(`give-up-${round}`, () => giveUp(batchId, sessionId));
    }
    return { taskId, batches };
  },
);

const extractSessionFn = inngest.createFunction(
  {
    id: "extract-session",
    triggers: [{ event: EVENTS.sessionActivity }],
    debounce: { key: "event.data.sessionKey", period: "1m" },
    retries: 2,
  },
  async ({ event, step }) =>
    step.run("extract", async () => {
      const { sessionKey, writeAccess, slackChannelId } = event.data as SessionActivityData;
      return { authors: await extractSession(sessionKey, writeAccess, slackChannelId) };
    }),
);

const flushBuffer = inngest.createFunction(
  {
    id: "memory-buffer-flush",
    triggers: [{ event: EVENTS.bufferPushed }],
    debounce: { key: 'event.data.channelId + ":" + event.data.threadKey', period: "60s" },
    retries: 2,
  },
  async ({ event, step }) =>
    step.run("flush", async () => {
      const { channelId, threadKey } = event.data as BufferPushedData;
      return { messages: await flush(channelId, threadKey === ROOT_THREAD_KEY ? null : threadKey) };
    }),
);

const MCP_REFRESH_AHEAD_MS = 30 * 60_000;

const mcpExpiry = cronFunction("mcp-expiry", "7,27,47 * * * *", async () => {
  const all = await listAllConnectionsWithProvider();
  const failing: Record<string, string> = {};
  for (const { connection, provider } of all) {
    if (provider.authHeader || awaitsReconnect(connection)) continue;
    const token = await ensureValidToken(connection, MCP_REFRESH_AHEAD_MS);
    if (!token.ok) failing[`${provider.id}/${connection.userId}`] = await handleTokenFailure(connection.userId, provider, token.error);
  }
  logger("McpExpiryWorker").info(`McpExpiryWorker: checked ${all.length} connection(s)`);
  return { checked: all.length, failing };
});

const mcpTokenRetry = inngest.createFunction(
  {
    id: "mcp-token-retry",
    triggers: [{ event: EVENTS.mcpTokenUnavailable }],
    singleton: { key: 'event.data.userId + ":" + event.data.providerId', mode: "skip" },
    retries: 2,
  },
  async ({ event, step }) => {
    const { userId, providerId } = event.data as McpTokenUnavailableData;
    for (const [index, delay] of TOKEN_RETRY_DELAYS.entries()) {
      await step.sleep(`wait-${index + 1}`, delay);
      const outcome = await step.run(`retry-${index + 1}`, () => retryToken(userId, providerId));
      if (outcome !== "unavailable") return { outcome, attempts: index + 1 };
    }
    await step.run("give-up", () => giveUpOnToken(userId, providerId));
    return { outcome: "expired", attempts: TOKEN_RETRY_DELAYS.length };
  },
);

const githubInstallationSync = inngest.createFunction(
  {
    id: "github-installation-sync",
    triggers: [{ event: EVENTS.githubInstallationChanged }],
    debounce: { key: "event.data.installationId", period: "30s" },
    retries: 3,
  },
  async ({ event, step }) => {
    const { installationId } = event.data as GithubInstallationChangedData;
    const repositories = await step.run("sync", () => syncInstallation(installationId));
    const pending = new Set(await step.run("pending", () => pendingBackfills()));
    for (const id of repositories.filter((repository) => pending.has(repository))) {
      await step.run(`backfill-${id}`, () => backfillRepository(id));
    }
    return { repositories: repositories.length };
  },
);

const githubPushComplete = inngest.createFunction(
  { id: "github-push-complete", triggers: [{ event: EVENTS.githubPushTruncated }], retries: 3 },
  async ({ event, step }) => step.run("compare", () => completePush(event.data as GithubPushTruncatedData)),
);

const githubSync = inngest.createFunction(
  { id: "github-sync", triggers: [{ cron: tz("40 4 * * *") }], retries: 2, concurrency: 1 },
  async ({ step }) => {
    const synced = await step.run("sync", () => syncAll());
    for (const id of await step.run("pending", () => pendingBackfills())) {
      await step.run(`backfill-${id}`, () => backfillRepository(id));
    }
    await step.run("retention", () => deleteCommitsBefore(new Date(Date.now() - COMMIT_RETENTION_DAYS * 86_400_000)));
    return synced;
  },
);
cronFunctions.add(githubSync);

const maintenance = cronFunction("maintenance", "*/5 * * * *", async () => {
  const dispatched = await dispatchUndispatched();
  const rescheduled = await scheduleMissingChecks();
  const revived = await reviveWatches();
  const stale = await staleKeys(120);
  for (const key of stale) await flush(key.channelId, key.threadTs);
  return { dispatched, rescheduled, revived, flushed: stale.length };
});

const cleanup = cronFunction("events-cleanup", "40 * * * *", async () => {
  await deleteLogsOlderThan(24);
  await deleteOlderThan(7);
  await clearTranscriptsOlderThan(7);
  await sweep();
  await pruneJobs(7);
  await deleteSandboxFilesOlderThan(30);
  await pruneProactivePosts();
  await prunePendingBindings();
  await pruneKaneoEvents(30);
  await pruneWatches(30);
});

const allFunctions = [
  runJob,
  proactiveSend,
  absenceFollowUp,
  absenceSharedFollowUp,
  absenceUnansweredFollowUp,
  welcomeNewMember,
  capabilityBuild,
  mcpTokenRetry,
  githubInstallationSync,
  githubPushComplete,
  githubSync,
  kaneoReply,
  extractSessionFn,
  flushBuffer,
  cronFunction("retrospection", "5 */3 * * *", async () => {
    await processAllBuckets();
    logger("RetrospectionWorker").info("RetrospectionWorker: completed");
  }),
  cronFunction("graph-review", "10 2 * * *", async () => {
    await reviewProcessedGraph();
    logger("GraphReviewWorker").info("GraphReviewWorker: completed");
  }),
  cronFunction("reminder-scheduler", "0 * * * *", async () => ({ scheduled: await scheduleReminders() })),
  cronFunction("skill-scheduler", "0 * * * *", async () => ({ scheduled: await scheduleCronSkills() })),
  cronFunction("firmowid-evening-scheduler", "0 9 * * 1-5", () => scheduleFirmowidEvening()),
  cronFunction("firmowid-morning-scheduler", "0 21 * * 0-4", () => scheduleFirmowidMorning()),
  cronFunction("analytics-rollup", "25 * * * *", async () => {
    await runRecent(4);
    logger("RollupWorker").info("RollupWorker: rolled up the last 4 day(s)");
  }),
  cronFunction("holiday-check", "0 10 * * 1-5", () => runHolidayCheck()),
  cronFunction("desk-plan", "0 15 * * 1-5", () => runDeskPlan()),
  cronFunction("desk-plan-heads-up", "5 10 * * 1-5", () => runDeskPlanHeadsUp()),
  cronFunction("nudges-work-start", "*/15 7-12 * * 1-5", async () => ({ sent: await runWorkStartNudges() })),
  cronFunction("nudges-weekly", "*/30 12-17 * * 5", async () => ({ sent: await runWeeklyWrapUps() })),
  cronFunction("nudges-hours", "0 19 * * 1-5", async () => ({ sent: await runEveningHours() })),
  cronFunction("nudges-project-summaries", "0 15 * * 5", async () => ({ posted: await runProjectSummaries() })),
  cronFunction("self-modify-cleanup", "20 * * * *", async () => ({ ...(await cleanUpClosedPulls()), ...(await sweepAutoMerge()) })),
  selfModifyAutoMerge,
  cronFunction("self-modify-rehearsals", "*/5 * * * *", async () => ({ live: await detectLive(), ...(await runRehearsals()) })),
  cronFunction("capability-sync", "*/10 * * * *", () => syncCapabilityRequests()),
  cronFunction("kaneo-sync", "*/5 * * * *", () => syncKaneo()),
  cronFunction("gitleaks-refresh", "0 3 * * *", () => refreshGitleaks()),
  cronFunction("self-review", SELF_REVIEW_CRONS, () => selfReviewCycle()),
  cronFunction("self-review-outreach", "30 9 * * 1-5", () => selfReviewMorning()),
  mcpExpiry,
  maintenance,
  cleanup,
];

export const functions = config.cronsEnabled ? allFunctions : allFunctions.filter((fn) => !cronFunctions.has(fn));
