import { Inngest } from "inngest";

export const inngest = new Inngest({ id: "manfrod", isDev: process.env.INNGEST_DEV === "1" });

export const EVENTS = {
  jobScheduled: "manfrod/job.scheduled",
  jobCancelled: "manfrod/job.cancelled",
  sessionActivity: "manfrod/session.activity",
  bufferPushed: "manfrod/memory.buffer.pushed",
  proactiveRequested: "manfrod/proactive.requested",
  absenceRecorded: "manfrod/absence.recorded",
  absenceAsked: "manfrod/absence.asked",
  absenceShared: "manfrod/absence.shared",
  capabilityApproved: "manfrod/capability.approved",
  mcpTokenUnavailable: "manfrod/mcp.token.unavailable",
  githubInstallationChanged: "manfrod/github.installation.changed",
  githubPushTruncated: "manfrod/github.push.truncated",
  welcomeRequested: "manfrod/welcome.requested",
  selfModifyPullChanged: "manfrod/self-modify.pull.changed",
  kaneoEventReceived: "manfrod/kaneo.event.received",
} as const;

export interface JobScheduledData {
  jobId: number;
  kind?: string;
  label?: string;
  userId?: string | null;
  scheduledAt?: string;
}

export interface SessionActivityData {
  sessionKey: string;
  writeAccess: string[];
  slackChannelId: string | null;
}

export interface BufferPushedData {
  channelId: string;
  threadKey: string;
}

export interface AbsenceRecordedData {
  userId: string;
  startDate: string;
  endDate: string;
  ranges?: { startDate: string; endDate: string }[];
  working: boolean;
  details?: string;
}

export interface McpTokenUnavailableData {
  userId: string;
  providerId: string;
}

export interface GithubInstallationChangedData {
  installationId: number;
}

export interface GithubPushTruncatedData {
  installationId: number;
  repositoryId: number;
  fullName: string;
  branch: string;
  before: string;
  after: string;
}

export type SelfModifyPullSource = "webhook" | "published" | "sweep";

export interface SelfModifyPullChangedData {
  pullNumber: number;
  source: SelfModifyPullSource;
}

export interface KaneoEventReceivedData {
  taskId: string;
}

export const ROOT_THREAD_KEY = "root";

export interface WelcomeRequestedData {
  claimKey: string;
  slackId: string;
  channelId: string;
  messageTs: string;
  text: string;
  delayMinutes: number;
}

export async function sendEvent(name: string, data: object, id?: string): Promise<boolean> {
  try {
    await inngest.send({ name, data: data as Record<string, unknown>, ...(id ? { id } : {}) });
    return true;
  } catch (error) {
    console.warn(`[warning] inngest: failed to send ${name}: ${(error as Error).message}`);
    return false;
  }
}
