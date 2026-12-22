import {
  absences,
  account,
  agentSecrets,
  agentSettings,
  agentTasks,
  agentTaskUpdates,
  auditEvents,
  avSessionWatches,
  capabilityRequests,
  channelMappings,
  channelNudges,
  conversations,
  costLimitStops,
  deskReservations,
  deskPlans,
  desks,
  facts,
  githubAccounts,
  githubCommits,
  githubInstallations,
  githubRepositories,
  googleIdentities,
  holidayPlans,
  jobProposals,
  jobs,
  kalafiorniaConnections,
  linearInstallations,
  links,
  mcpConnections,
  mcpCustomProviders,
  mcpOauthClients,
  messageFeedback,
  messages,
  nodes,
  nudgeDeliveries,
  nudgePreferences,
  officeLayouts,
  officeMembers,
  officePresence,
  officeVisits,
  projectKaneoConnections,
  projectLinearConnections,
  projects,
  recurringJobEvents,
  recurringJobRecords,
  recurringReminders,
  selfModifyMerges,
  selfModifyPulls,
  selfModifyRehearsals,
  selfReviewCases,
  selfReviewFindings,
  sentDms,
  users,
  welcomeMessages,
} from "../../db/drizzle/schema.ts";

export * from "../../db/drizzle/schema.ts";
export * from "../../db/drizzle/relations.ts";

export interface BufferedMessage {
  user: string;
  user_name: string | null;
  text: string;
  ts: string;
}

export type User = typeof users.$inferSelect;
export type Node = typeof nodes.$inferSelect;
export type Link = typeof links.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type Conversation = typeof conversations.$inferSelect;
export type Fact = typeof facts.$inferSelect;
export type Absence = typeof absences.$inferSelect;
export type HolidayPlan = typeof holidayPlans.$inferSelect;
export type Project = typeof projects.$inferSelect;
export type ChannelMapping = typeof channelMappings.$inferSelect;
export type RecurringReminder = typeof recurringReminders.$inferSelect;
export type RecurringJobRecord = typeof recurringJobRecords.$inferSelect;
export type RecurringJobEvent = typeof recurringJobEvents.$inferSelect;
export type JobProposal = typeof jobProposals.$inferSelect;
export type CostLimitStop = typeof costLimitStops.$inferSelect;
export type Desk = typeof desks.$inferSelect;
export type DeskReservation = typeof deskReservations.$inferSelect;
export type DeskPlan = typeof deskPlans.$inferSelect;
export type OfficeLayout = typeof officeLayouts.$inferSelect;
export type OfficeMember = typeof officeMembers.$inferSelect;
export type OfficePresence = typeof officePresence.$inferSelect;
export type OfficeVisit = typeof officeVisits.$inferSelect;
export type McpConnection = typeof mcpConnections.$inferSelect;
export type McpCustomProvider = typeof mcpCustomProviders.$inferSelect;
export type McpOauthClient = typeof mcpOauthClients.$inferSelect;
export type GoogleIdentity = typeof googleIdentities.$inferSelect;
export type KalafiorniaConnection = typeof kalafiorniaConnections.$inferSelect;
export type ProjectLinearConnection = typeof projectLinearConnections.$inferSelect;
export type ProjectKaneoConnection = typeof projectKaneoConnections.$inferSelect;
export type LinearInstallation = typeof linearInstallations.$inferSelect;
export type Job = typeof jobs.$inferSelect;
export type AgentSecret = typeof agentSecrets.$inferSelect;
export type AgentSetting = typeof agentSettings.$inferSelect;
export type Account = typeof account.$inferSelect;
export type AuditEvent = typeof auditEvents.$inferSelect;
export type MessageFeedback = typeof messageFeedback.$inferSelect;
export type SelfReviewFinding = typeof selfReviewFindings.$inferSelect;
export type SelfReviewCase = typeof selfReviewCases.$inferSelect;
export type SelfModifyPull = typeof selfModifyPulls.$inferSelect;
export type SelfModifyMerge = typeof selfModifyMerges.$inferSelect;
export type SelfModifyRehearsal = typeof selfModifyRehearsals.$inferSelect;
export type NudgeDelivery = typeof nudgeDeliveries.$inferSelect;
export type NudgePreference = typeof nudgePreferences.$inferSelect;
export type ChannelNudge = typeof channelNudges.$inferSelect;
export type AgentTask = typeof agentTasks.$inferSelect;
export type AvSessionWatch = typeof avSessionWatches.$inferSelect;
export type AgentTaskUpdate = typeof agentTaskUpdates.$inferSelect;
export type SentDm = typeof sentDms.$inferSelect;
export type CapabilityRequest = typeof capabilityRequests.$inferSelect;
export type GithubInstallation = typeof githubInstallations.$inferSelect;
export type GithubRepository = typeof githubRepositories.$inferSelect;
export type GithubAccount = typeof githubAccounts.$inferSelect;
export type GithubCommit = typeof githubCommits.$inferSelect;
export type WelcomeMessage = typeof welcomeMessages.$inferSelect;
