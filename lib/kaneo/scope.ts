import { config } from "../config.ts";
import { getActiveMapping } from "../memory/access.ts";
import { getConnection } from "./index.ts";

export const KANEO_TOOL_ACCESS = {
  "kaneo-list-tasks": { write: false },
  "kaneo-get-task": { write: false },
  "kaneo-search-tasks": { write: false },
  "kaneo-create-task": { write: true },
  "kaneo-update-task": { write: true },
  "kaneo-comment-task": { write: true },
} as const;

export type KaneoToolName = keyof typeof KANEO_TOOL_ACCESS;
export const KANEO_TOOL_NAMES = Object.keys(KANEO_TOOL_ACCESS) as KaneoToolName[];

export type KaneoScope =
  { kind: "project"; projectId: string; projectName: string | null; kaneoProjectName: string } | { kind: "dm" } | { kind: "none" };

export async function channelKaneoScope(channel: string | null): Promise<KaneoScope | null> {
  if (!config.kaneoApiKey) return null;
  const mapping = channel ? await getActiveMapping(channel) : null;
  if (!mapping?.projectId) return { kind: channel?.startsWith("D") ? "dm" : "none" };
  const connection = await getConnection(mapping.projectId);
  if (!connection) return { kind: "none" };
  return {
    kind: "project",
    projectId: mapping.projectId,
    projectName: mapping.project?.name ?? null,
    kaneoProjectName: connection.kaneoProjectName,
  };
}
