import { and, asc, countDistinct, desc, eq, isNull, sql } from "drizzle-orm";
import { isAdmin, isSystemUser, listUsers } from "../accounts.ts";
import { LANGUAGES, languageSettings } from "../agent-settings.ts";
import { autoMergeEnabled } from "../self-modify-merge/settings.ts";
import { welcomeEnabled } from "../welcome/store.ts";
import { db, tables } from "../db/index.ts";
import { listPendingJobs } from "../jobs/index.ts";
import { listConnections as listKaneoConnections } from "../kaneo/index.ts";
import { listConnections } from "../linear/index.ts";
import { listInstallations } from "../linear/installation.ts";
import { listAllRecurringReminders } from "../memory/reminders.ts";
import { listCronRoutines } from "../routines.ts";

const { absences, channelMappings, projectMemberships, projects: projectsTable, users: usersTable } = tables;
const stamp = (value: unknown) => (value instanceof Date ? value.toISOString() : value ? String(value) : null);

export async function loadAccessData() {
  const projects = await db
    .select({
      id: projectsTable.id,
      slug: projectsTable.slug,
      name: projectsTable.name,
      channel_count: countDistinct(channelMappings.id),
      member_count: countDistinct(projectMemberships.id),
    })
    .from(projectsTable)
    .leftJoin(channelMappings, eq(channelMappings.projectId, projectsTable.id))
    .leftJoin(projectMemberships, and(eq(projectMemberships.projectId, projectsTable.id), isNull(projectMemberships.removedAt)))
    .groupBy(projectsTable.id)
    .orderBy(asc(projectsTable.slug));

  const channels = await db
    .select({
      id: channelMappings.id,
      slack_channel_id: channelMappings.slackChannelId,
      slack_channel_name: channelMappings.slackChannelName,
      client_id: channelMappings.clientId,
      status: channelMappings.status,
      source: channelMappings.source,
      project_slug: projectsTable.slug,
    })
    .from(channelMappings)
    .leftJoin(projectsTable, eq(projectsTable.id, channelMappings.projectId))
    .orderBy(desc(channelMappings.insertedAt));

  const users = await listUsers();

  const memberRows = await db
    .select({
      user_id: projectMemberships.userId,
      project_id: projectsTable.id,
      project_name: projectsTable.name,
      project_slug: projectsTable.slug,
      source: projectMemberships.source,
    })
    .from(projectMemberships)
    .innerJoin(projectsTable, eq(projectsTable.id, projectMemberships.projectId))
    .where(isNull(projectMemberships.removedAt))
    .orderBy(asc(projectsTable.slug));
  const members = users
    .filter((user) => !isSystemUser(user))
    .map((user) => ({
      user_id: user.id,
      user_name: user.name,
      user_slack_id: user.slackId,
      is_admin: isAdmin(user),
      memberships: memberRows
        .filter((row) => row.user_id === user.id)
        .map(({ project_id, project_name, project_slug, source }) => ({ project_id, project_name, project_slug, source })),
    }))
    .sort((a, b) => (a.user_name ?? "").localeCompare(b.user_name ?? ""));

  const vacations = (
    await db
      .select({
        id: absences.id,
        start_date: absences.startDate,
        end_date: absences.endDate,
        kind: absences.kind,
        details: absences.details,
        access: absences.access,
        user_name: usersTable.name,
        user_slack_id: usersTable.slackId,
        inserted_at: absences.insertedAt,
        updated_at: absences.updatedAt,
      })
      .from(absences)
      .leftJoin(usersTable, eq(usersTable.id, absences.userId))
      .orderBy(desc(absences.startDate), desc(absences.insertedAt))
  ).map((row) => ({ ...row, inserted_at: stamp(row.inserted_at), updated_at: stamp(row.updated_at) }));

  const cronRows = [
    ...listCronRoutines().map((skill) => ({
      type: "skill" as const,
      id: null as string | null,
      name: skill.name,
      cron: skill.cron ?? "",
      timezone: "Europe/Warsaw",
      enabled: true,
      owner_name: "Skill" as string | null,
      owner_slack_id: null as string | null,
      detail: skill.description,
      channel: skill.channel,
    })),
    ...(await listAllRecurringReminders()).map((reminder) => ({
      type: "user" as const,
      id: reminder.id as string | null,
      name: reminder.name,
      cron: reminder.cron,
      timezone: reminder.timezone,
      enabled: reminder.enabled,
      owner_name: reminder.user?.name ?? null,
      owner_slack_id: reminder.user?.slackId ?? null,
      detail: reminder.instructions,
      channel: null as string | null,
    })),
  ].sort((a, b) => a.name.localeCompare(b.name));

  const usersById = new Map(users.map((user) => [user.id, user]));
  const reminderRows = (await listPendingJobs("trigger", sql`${tables.jobs.args}->>'trigger_id' LIKE 'reminder_%'`)).map((job) => {
    const args = job.args as Record<string, string>;
    const owner = usersById.get(args.user_id);
    return {
      id: job.id,
      message: args.message ?? args.prompt,
      scheduled_at: job.scheduledAt.toISOString(),
      state: job.state,
      owner_name: owner?.name ?? null,
      owner_slack_id: owner?.slackId ?? null,
    };
  });

  const linearConnections = (await listConnections()).map((connection) => ({
    id: connection.id,
    project_slug: connection.project?.slug ?? null,
    project_name: connection.project?.name ?? null,
    status: connection.status,
    linear_team_name: connection.linearTeamName,
    auth: connection.installationId ? "app" : connection.encryptedApiKey ? "key" : "none",
    installation_id: connection.installationId,
    workspace: connection.organizationName,
    inserted_at: connection.insertedAt.toISOString(),
  }));

  const kaneoConnections = (await listKaneoConnections()).map((connection) => ({
    id: connection.id,
    project_id: connection.projectId,
    project_slug: connection.project.slug,
    workspace: connection.workspaceName,
    kaneo_project: `${connection.kaneoProjectName} (${connection.kaneoProjectSlug})`,
    inserted_at: connection.insertedAt.toISOString(),
  }));

  const linearInstallations = (await listInstallations()).map((installation) => {
    const installer = installation.installedByUserId ? usersById.get(installation.installedByUserId) : null;
    return {
      id: installation.id,
      organization_name: installation.organizationName,
      status: installation.status,
      installed_by: installer?.name ?? installer?.email ?? null,
      projects: linearConnections.filter((connection) => connection.installation_id === installation.id).length,
      updated_at: installation.updatedAt.toISOString(),
    };
  });

  return {
    projects,
    channels,
    members,
    users: users.map((user) => ({ id: user.id, label: user.name || user.email || user.slackId })),
    vacations,
    cronRows,
    reminderRows,
    linearConnections,
    linearInstallations,
    kaneoConnections,
    languages: await languageSettings(),
    languageOptions: Object.entries(LANGUAGES).map(([value, label]) => ({ value, label })),
    autoMerge: await autoMergeEnabled(),
    welcome: await welcomeEnabled(),
  };
}

export type AccessData = Awaited<ReturnType<typeof loadAccessData>>;
