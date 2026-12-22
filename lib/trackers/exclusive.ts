import { and, eq } from "drizzle-orm";
import { type Db, tables } from "../db/index.ts";

const { projectKaneoConnections, projectLinearConnections, projects } = tables;

export type Tracker = "linear" | "kaneo";
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export const OTHER_TRACKER_CONNECTED = "other_tracker_connected";

export async function otherTrackerConnected(tx: Transaction, projectId: string, wanted: Tracker): Promise<boolean> {
  await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).for("update");
  const rows =
    wanted === "kaneo"
      ? await tx
          .select({ id: projectLinearConnections.id })
          .from(projectLinearConnections)
          .where(and(eq(projectLinearConnections.projectId, projectId), eq(projectLinearConnections.status, "connected")))
      : await tx
          .select({ id: projectKaneoConnections.id })
          .from(projectKaneoConnections)
          .where(eq(projectKaneoConnections.projectId, projectId));
  return rows.length > 0;
}
