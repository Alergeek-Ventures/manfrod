import { getUserBySlackId } from "../accounts.ts";
import { getProject, refresh } from "../linear/status.ts";
import { logger } from "../log.ts";
import { post, respond } from "../slack/api.ts";
import { OTHER_TRACKER_CONNECTED } from "../trackers/exclusive.ts";
import { connect, disconnect, type LinkableProject, linkableProjects } from "./index.ts";

const log = logger("Kaneo.Status");
export const KANEO_CONNECT_CALLBACK_ID = "kaneo_connect_modal";
const PROJECT_BLOCK_ID = "kaneo_project_block";
const PROJECT_ACTION_ID = "kaneo_project_select";
const MAX_OPTIONS = 100;
const OPTION_CHARS = 75;

const textBlock = (text: string) => ({ type: "section", text: { type: "mrkdwn", text } });
const plain = (text: string) => ({ type: "plain_text", text: text.length > OPTION_CHARS ? `${text.slice(0, OPTION_CHARS - 1)}…` : text });

export function projectOptionGroups(projects: LinkableProject[]) {
  const byWorkspace = new Map<string, LinkableProject[]>();
  for (const project of projects) byWorkspace.set(project.workspace.id, [...(byWorkspace.get(project.workspace.id) ?? []), project]);
  return [...byWorkspace.values()].slice(0, MAX_OPTIONS).map((group) => ({
    label: plain(group[0].workspace.name),
    options: group.slice(0, MAX_OPTIONS).map((project) => ({
      text: plain(`${project.name} (${project.slug})`),
      value: `${project.workspace.id}:${project.id}`,
    })),
  }));
}

async function pickerBlocks(slackUserId: string): Promise<{ blocks: unknown[]; submit: boolean }> {
  const message = (text: string) => ({ blocks: [textBlock(`❌ ${text}`)], submit: false });
  const user = await getUserBySlackId(slackUserId);
  if (!user?.email) return message("Nie znam Twojego adresu e-mail, więc nie wiem, które projekty Kaneo możesz podpiąć.");
  const projects = await linkableProjects(user.email);
  if (!projects.ok) return message(`Nie udało się pobrać projektów z Kaneo: ${projects.error}`);
  if (projects.value.length === 0) {
    return message(
      `Nie ma projektu Kaneo, do którego dostęp macie i Ty (${user.email}), i Manfrod. Sprawdź w Kaneo, czy jesteś w tym workspace i czy aplikacja Manfrod jest w nim zainstalowana (Settings → Workspace → Apps) z dostępem do projektu.`,
    );
  }
  return {
    submit: true,
    blocks: [
      {
        type: "input",
        block_id: PROJECT_BLOCK_ID,
        label: { type: "plain_text", text: "Projekt Kaneo dla tego projektu" },
        element: { type: "static_select", action_id: PROJECT_ACTION_ID, option_groups: projectOptionGroups(projects.value) },
      },
    ],
  };
}

export async function openKaneoModal(triggerId: string, slackUserId: string, projectId: string, responseUrl: string | null): Promise<void> {
  const base = {
    type: "modal",
    callback_id: KANEO_CONNECT_CALLBACK_ID,
    private_metadata: JSON.stringify({ project_id: projectId, response_url: responseUrl }),
    title: { type: "plain_text", text: "Połącz z Kaneo" },
    close: { type: "plain_text", text: "Anuluj" },
  };
  const opened = await post("views.open", { trigger_id: triggerId, view: { ...base, blocks: [textBlock("Ładuję projekty z Kaneo…")] } });
  const viewId = opened.ok ? (opened.body.view as { id?: string } | undefined)?.id : undefined;
  if (!viewId) return log.error("Kaneo.Status: could not open the connect modal");
  const { blocks, submit } = await pickerBlocks(slackUserId);
  await post("views.update", {
    view_id: viewId,
    view: { ...base, ...(submit ? { submit: { type: "plain_text", text: "Zapisz" } } : {}), blocks },
  });
}

export const selectedKaneoProject = (payload: Record<string, any>): string | null =>
  payload.view?.state?.values?.[PROJECT_BLOCK_ID]?.[PROJECT_ACTION_ID]?.selected_option?.value ?? null;

function failureText(error: string): string {
  if (error === OTHER_TRACKER_CONNECTED) return "❌ Ten projekt ma podpiętego Lineara. Odłącz go, zanim połączysz Kaneo.";
  if (error === "no_access") return "❌ Nie masz dostępu do tego projektu w Kaneo, więc nie możesz go podpiąć.";
  log.error(`Kaneo.Status: connect failed: ${error}`);
  return "❌ Nie udało się zapisać połączenia z Kaneo. Spróbuj ponownie.";
}

export async function handleKaneoSubmission(privateMetadata: string, slackUserId: string, selected: string | null): Promise<void> {
  const { project_id: projectId, response_url: responseUrl } = JSON.parse(privateMetadata) as {
    project_id: string;
    response_url: string | null;
  };
  const [workspaceId, kaneoProjectId] = (selected ?? "").split(":");
  const user = await getUserBySlackId(slackUserId);
  const result =
    user && workspaceId && kaneoProjectId
      ? await connect(projectId, user, workspaceId, kaneoProjectId)
      : ({ ok: false, error: "no_access" } as const);
  if (!result.ok) {
    if (responseUrl) await respond(responseUrl, { response_type: "ephemeral", replace_original: false, text: failureText(result.error) });
    return;
  }
  const project = await getProject(projectId);
  if (project) await refresh(responseUrl, project);
}

export async function disconnectKaneo(projectId: string, responseUrl: string | null): Promise<void> {
  await disconnect(projectId);
  const project = await getProject(projectId);
  if (project) await refresh(responseUrl, project);
}
