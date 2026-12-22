import { relations } from "drizzle-orm/relations";
import { conversations, nodes, projects, users, recurringReminders, links, auditEvents, messages, desks, deskReservations, officeLayouts, officeMembers, officePresence, officeVisits, deskPlans, projectMemberships, facts, mcpCustomProviders, googleIdentities, userTokens, channelMappings, mcpConnections, usageDailyRollups, activityDailyRollups, threadKicks, messageFeedback, kalafiorniaConnections, projectLinearConnections, projectKaneoConnections, linearInstallations, agentSecrets, session, account, selfReviewCases, selfReviewFindings, nudgeDeliveries, nudgePreferences, recurringJobRecords, recurringJobEvents, jobProposals, absences, holidayPlans } from "./schema";

export const nodesRelations = relations(nodes, ({one, many}) => ({
	conversation: one(conversations, {
		fields: [nodes.conversationId],
		references: [conversations.id]
	}),
	project: one(projects, {
		fields: [nodes.projectId],
		references: [projects.id]
	}),
	user: one(users, {
		fields: [nodes.userId],
		references: [users.id],
		relationName: "nodes_userId_users_id"
	}),
	links_nodeAId: many(links, {
		relationName: "links_nodeAId_nodes_id"
	}),
	links_nodeBId: many(links, {
		relationName: "links_nodeBId_nodes_id"
	}),
	users: many(users, {
		relationName: "users_soulNodeId_nodes_id"
	}),
}));

export const conversationsRelations = relations(conversations, ({one, many}) => ({
	nodes: many(nodes),
	messages: many(messages),
	user: one(users, {
		fields: [conversations.userId],
		references: [users.id]
	}),
}));

export const projectsRelations = relations(projects, ({many}) => ({
	nodes: many(nodes),
	projectMemberships: many(projectMemberships),
	channelMappings: many(channelMappings),
	projectLinearConnections: many(projectLinearConnections),
	projectKaneoConnections: many(projectKaneoConnections),
}));

export const usersRelations = relations(users, ({one, many}) => ({
	nudgeDeliveries: many(nudgeDeliveries),
	nudgePreferences: many(nudgePreferences),
	absences: many(absences),
	holidayPlans: many(holidayPlans),
	nodes: many(nodes, {
		relationName: "nodes_userId_users_id"
	}),
	recurringReminders: many(recurringReminders),
	auditEvents: many(auditEvents),
	messages: many(messages),
	conversations: many(conversations),
	deskReservations: many(deskReservations),
	desks: many(desks),
	officeMembers: many(officeMembers),
	officePresences: many(officePresence),
	officeVisits: many(officeVisits),
	projectMemberships: many(projectMemberships),
	facts: many(facts),
	mcpCustomProviders: many(mcpCustomProviders),
	googleIdentities: many(googleIdentities),
	userTokens: many(userTokens),
	channelMappings: many(channelMappings),
	mcpConnections: many(mcpConnections),
	usageDailyRollups: many(usageDailyRollups),
	activityDailyRollups: many(activityDailyRollups),
	threadKicks: many(threadKicks),
	messageFeedbacks: many(messageFeedback),
	kalafiorniaConnections: many(kalafiorniaConnections),
	projectLinearConnections: many(projectLinearConnections),
	projectKaneoConnections: many(projectKaneoConnections),
	linearInstallations: many(linearInstallations),
	agentSecrets: many(agentSecrets),
	node: one(nodes, {
		fields: [users.soulNodeId],
		references: [nodes.id],
		relationName: "users_soulNodeId_nodes_id"
	}),
	sessions: many(session),
	accounts: many(account),
	jobProposals_ownerUserId: many(jobProposals, {
		relationName: "jobProposals_ownerUserId_users_id"
	}),
	jobProposals_decidedByUserId: many(jobProposals, {
		relationName: "jobProposals_decidedByUserId_users_id"
	}),
}));

export const recurringRemindersRelations = relations(recurringReminders, ({one, many}) => ({
	user: one(users, {
		fields: [recurringReminders.userId],
		references: [users.id]
	}),
	recurringJobRecords: many(recurringJobRecords),
	recurringJobEvents: many(recurringJobEvents),
}));

export const linksRelations = relations(links, ({one}) => ({
	node_nodeAId: one(nodes, {
		fields: [links.nodeAId],
		references: [nodes.id],
		relationName: "links_nodeAId_nodes_id"
	}),
	node_nodeBId: one(nodes, {
		fields: [links.nodeBId],
		references: [nodes.id],
		relationName: "links_nodeBId_nodes_id"
	}),
}));

export const auditEventsRelations = relations(auditEvents, ({one}) => ({
	user: one(users, {
		fields: [auditEvents.userId],
		references: [users.id]
	}),
}));

export const messagesRelations = relations(messages, ({one}) => ({
	conversation: one(conversations, {
		fields: [messages.conversationId],
		references: [conversations.id]
	}),
	user: one(users, {
		fields: [messages.userId],
		references: [users.id]
	}),
}));

export const deskReservationsRelations = relations(deskReservations, ({one}) => ({
	desk: one(desks, {
		fields: [deskReservations.deskId],
		references: [desks.id]
	}),
	user: one(users, {
		fields: [deskReservations.userId],
		references: [users.id]
	}),
}));

export const officeLayoutsRelations = relations(officeLayouts, ({many}) => ({
	desks: many(desks),
	officeMembers: many(officeMembers),
	officeVisits: many(officeVisits),
	deskPlans: many(deskPlans),
}));

export const officeMembersRelations = relations(officeMembers, ({one}) => ({
	officeLayout: one(officeLayouts, {
		fields: [officeMembers.layoutId],
		references: [officeLayouts.id]
	}),
	user: one(users, {
		fields: [officeMembers.userId],
		references: [users.id]
	}),
}));

export const officePresenceRelations = relations(officePresence, ({one}) => ({
	user: one(users, {
		fields: [officePresence.userId],
		references: [users.id]
	}),
}));

export const officeVisitsRelations = relations(officeVisits, ({one}) => ({
	user: one(users, {
		fields: [officeVisits.createdBy],
		references: [users.id]
	}),
	officeLayout: one(officeLayouts, {
		fields: [officeVisits.layoutId],
		references: [officeLayouts.id]
	}),
}));

export const deskPlansRelations = relations(deskPlans, ({one}) => ({
	officeLayout: one(officeLayouts, {
		fields: [deskPlans.layoutId],
		references: [officeLayouts.id]
	}),
}));

export const desksRelations = relations(desks, ({one, many}) => ({
	officeLayout: one(officeLayouts, {
		fields: [desks.layoutId],
		references: [officeLayouts.id]
	}),
	user: one(users, {
		fields: [desks.ownerUserId],
		references: [users.id]
	}),
	deskReservations: many(deskReservations),
}));

export const projectMembershipsRelations = relations(projectMemberships, ({one}) => ({
	project: one(projects, {
		fields: [projectMemberships.projectId],
		references: [projects.id]
	}),
	user: one(users, {
		fields: [projectMemberships.userId],
		references: [users.id]
	}),
}));

export const factsRelations = relations(facts, ({one}) => ({
	user: one(users, {
		fields: [facts.setByUserId],
		references: [users.id]
	}),
}));

export const mcpCustomProvidersRelations = relations(mcpCustomProviders, ({one}) => ({
	user: one(users, {
		fields: [mcpCustomProviders.userId],
		references: [users.id]
	}),
}));

export const googleIdentitiesRelations = relations(googleIdentities, ({one}) => ({
	user: one(users, {
		fields: [googleIdentities.userId],
		references: [users.id]
	}),
}));

export const userTokensRelations = relations(userTokens, ({one}) => ({
	user: one(users, {
		fields: [userTokens.userId],
		references: [users.id]
	}),
}));

export const channelMappingsRelations = relations(channelMappings, ({one}) => ({
	project: one(projects, {
		fields: [channelMappings.projectId],
		references: [projects.id]
	}),
	user: one(users, {
		fields: [channelMappings.setByUserId],
		references: [users.id]
	}),
}));

export const mcpConnectionsRelations = relations(mcpConnections, ({one}) => ({
	user: one(users, {
		fields: [mcpConnections.userId],
		references: [users.id]
	}),
}));

export const usageDailyRollupsRelations = relations(usageDailyRollups, ({one}) => ({
	user: one(users, {
		fields: [usageDailyRollups.userId],
		references: [users.id]
	}),
}));

export const activityDailyRollupsRelations = relations(activityDailyRollups, ({one}) => ({
	user: one(users, {
		fields: [activityDailyRollups.userId],
		references: [users.id]
	}),
}));

export const threadKicksRelations = relations(threadKicks, ({one}) => ({
	user: one(users, {
		fields: [threadKicks.userId],
		references: [users.id]
	}),
}));

export const messageFeedbackRelations = relations(messageFeedback, ({one, many}) => ({
	user: one(users, {
		fields: [messageFeedback.userId],
		references: [users.id]
	}),
	selfReviewCases: many(selfReviewCases),
}));

export const kalafiorniaConnectionsRelations = relations(kalafiorniaConnections, ({one}) => ({
	user: one(users, {
		fields: [kalafiorniaConnections.userId],
		references: [users.id]
	}),
}));

export const projectLinearConnectionsRelations = relations(projectLinearConnections, ({one}) => ({
	user: one(users, {
		fields: [projectLinearConnections.connectedByUserId],
		references: [users.id]
	}),
	linearInstallation: one(linearInstallations, {
		fields: [projectLinearConnections.installationId],
		references: [linearInstallations.id]
	}),
	project: one(projects, {
		fields: [projectLinearConnections.projectId],
		references: [projects.id]
	}),
}));

export const projectKaneoConnectionsRelations = relations(projectKaneoConnections, ({one}) => ({
	user: one(users, {
		fields: [projectKaneoConnections.connectedByUserId],
		references: [users.id]
	}),
	project: one(projects, {
		fields: [projectKaneoConnections.projectId],
		references: [projects.id]
	}),
}));

export const linearInstallationsRelations = relations(linearInstallations, ({one, many}) => ({
	projectLinearConnections: many(projectLinearConnections),
	user: one(users, {
		fields: [linearInstallations.installedByUserId],
		references: [users.id]
	}),
}));

export const agentSecretsRelations = relations(agentSecrets, ({one}) => ({
	user: one(users, {
		fields: [agentSecrets.updatedByUserId],
		references: [users.id]
	}),
}));

export const sessionRelations = relations(session, ({one}) => ({
	user: one(users, {
		fields: [session.userId],
		references: [users.id]
	}),
}));

export const accountRelations = relations(account, ({one}) => ({
	user: one(users, {
		fields: [account.userId],
		references: [users.id]
	}),
}));

export const selfReviewCasesRelations = relations(selfReviewCases, ({one}) => ({
	messageFeedback: one(messageFeedback, {
		fields: [selfReviewCases.feedbackId],
		references: [messageFeedback.id]
	}),
	selfReviewFinding: one(selfReviewFindings, {
		fields: [selfReviewCases.findingId],
		references: [selfReviewFindings.id]
	}),
}));

export const selfReviewFindingsRelations = relations(selfReviewFindings, ({many}) => ({
	selfReviewCases: many(selfReviewCases),
}));

export const nudgeDeliveriesRelations = relations(nudgeDeliveries, ({one}) => ({
	user: one(users, {
		fields: [nudgeDeliveries.userId],
		references: [users.id]
	}),
}));

export const nudgePreferencesRelations = relations(nudgePreferences, ({one}) => ({
	user: one(users, {
		fields: [nudgePreferences.userId],
		references: [users.id]
	}),
}));

export const recurringJobRecordsRelations = relations(recurringJobRecords, ({one}) => ({
	recurringReminder: one(recurringReminders, {
		fields: [recurringJobRecords.reminderId],
		references: [recurringReminders.id]
	}),
}));

export const recurringJobEventsRelations = relations(recurringJobEvents, ({one}) => ({
	recurringReminder: one(recurringReminders, {
		fields: [recurringJobEvents.reminderId],
		references: [recurringReminders.id]
	}),
}));

export const jobProposalsRelations = relations(jobProposals, ({one}) => ({
	user_ownerUserId: one(users, {
		fields: [jobProposals.ownerUserId],
		references: [users.id],
		relationName: "jobProposals_ownerUserId_users_id"
	}),
	user_decidedByUserId: one(users, {
		fields: [jobProposals.decidedByUserId],
		references: [users.id],
		relationName: "jobProposals_decidedByUserId_users_id"
	}),
}));

export const absencesRelations = relations(absences, ({one}) => ({
	user: one(users, {
		fields: [absences.userId],
		references: [users.id]
	}),
}));

export const holidayPlansRelations = relations(holidayPlans, ({one}) => ({
	user: one(users, {
		fields: [holidayPlans.userId],
		references: [users.id]
	}),
}));
