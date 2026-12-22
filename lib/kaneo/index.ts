import { asc, eq } from "drizzle-orm";
import { config } from "../config.ts";
import { db, tables } from "../db/index.ts";
import type { ProjectKaneoConnection } from "../db/schema.ts";
import { OTHER_TRACKER_CONNECTED, otherTrackerConnected } from "../trackers/exclusive.ts";
import { type KaneoProject, type KaneoWorkspace, type KResult, listProjects, listWorkspaces, projectMembers } from "./client.ts";

const { projectKaneoConnections, projects } = tables;

export type KaneoConnection = ProjectKaneoConnection;
export type LinkableProject = KaneoProject & { workspace: KaneoWorkspace };

export async function getConnection(projectId: string | null | undefined): Promise<KaneoConnection | null> {
  if (!projectId) return null;
  const [row] = await db.select().from(projectKaneoConnections).where(eq(projectKaneoConnections.projectId, projectId)).limit(1);
  return row ?? null;
}

export async function listConnections() {
  const rows = await db
    .select({ connection: projectKaneoConnections, project: projects })
    .from(projectKaneoConnections)
    .innerJoin(projects, eq(projects.id, projectKaneoConnections.projectId))
    .orderBy(asc(projectKaneoConnections.insertedAt));
  return rows.map((row) => ({ ...row.connection, project: row.project }));
}

export async function connectionsTo(kaneoProjectId: string): Promise<KaneoConnection[]> {
  return db
    .select()
    .from(projectKaneoConnections)
    .where(eq(projectKaneoConnections.kaneoProjectId, kaneoProjectId))
    .orderBy(asc(projectKaneoConnections.insertedAt));
}

export const ticketId = (connection: Pick<KaneoConnection, "kaneoProjectSlug">, number: number | null | undefined) =>
  `${connection.kaneoProjectSlug}-${number ?? "?"}`;

export const taskUrlBase = (connection: Pick<KaneoConnection, "workspaceSlug">) =>
  `${config.kaneoUrl}/${encodeURIComponent(connection.workspaceSlug)}/task`;

const sameEmail = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

async function canAccess(email: string, workspaceId: string, projectId?: string): Promise<KResult<boolean>> {
  const members = await projectMembers(workspaceId, projectId);
  return members.ok ? { ok: true, value: members.value.some((member) => sameEmail(member.email, email)) } : members;
}

export async function linkableProjects(email: string): Promise<KResult<LinkableProject[]>> {
  const workspaces = await listWorkspaces();
  if (!workspaces.ok) return workspaces;
  const linkable: LinkableProject[] = [];
  for (const workspace of workspaces.value) {
    const member = await canAccess(email, workspace.id);
    if (!member.ok) return member;
    if (!member.value) continue;
    const found = await listProjects(workspace.id);
    if (!found.ok) return found;
    const access = await Promise.all(found.value.map((project) => canAccess(email, workspace.id, project.id)));
    for (const [index, project] of found.value.entries()) {
      const allowed = access[index];
      if (!allowed.ok) return allowed;
      if (allowed.value) linkable.push({ ...project, workspace });
    }
  }
  return { ok: true, value: linkable };
}

async function linkableProject(email: string, workspaceId: string, kaneoProjectId: string): Promise<KResult<LinkableProject | null>> {
  const workspaces = await listWorkspaces();
  if (!workspaces.ok) return workspaces;
  const workspace = workspaces.value.find((candidate) => candidate.id === workspaceId);
  if (!workspace) return { ok: true, value: null };
  const found = await listProjects(workspace.id);
  if (!found.ok) return found;
  const project = found.value.find((candidate) => candidate.id === kaneoProjectId);
  if (!project) return { ok: true, value: null };
  const allowed = await canAccess(email, workspace.id, project.id);
  if (!allowed.ok) return allowed;
  return { ok: true, value: allowed.value ? { ...project, workspace } : null };
}

export async function connect(
  projectId: string,
  user: { id: string; email: string | null },
  workspaceId: string,
  kaneoProjectId: string,
): Promise<KResult<KaneoConnection>> {
  if (!user.email) return { ok: false, error: "no_access" };
  const project = await linkableProject(user.email, workspaceId, kaneoProjectId);
  if (!project.ok) return project;
  if (!project.value) return { ok: false, error: "no_access" };
  const values = {
    projectId,
    workspaceId: project.value.workspace.id,
    workspaceSlug: project.value.workspace.slug,
    workspaceName: project.value.workspace.name,
    kaneoProjectId: project.value.id,
    kaneoProjectSlug: project.value.slug,
    kaneoProjectName: project.value.name,
    connectedByUserId: user.id,
  };
  return db.transaction(async (tx) => {
    if (await otherTrackerConnected(tx, projectId, "kaneo")) return { ok: false, error: OTHER_TRACKER_CONNECTED };
    const [row] = await tx
      .insert(projectKaneoConnections)
      .values(values)
      .onConflictDoUpdate({ target: projectKaneoConnections.projectId, set: values })
      .returning();
    return { ok: true, value: row };
  });
}

export async function disconnect(projectId: string): Promise<void> {
  await db.delete(projectKaneoConnections).where(eq(projectKaneoConnections.projectId, projectId));
}
