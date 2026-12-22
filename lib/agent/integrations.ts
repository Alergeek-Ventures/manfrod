import { isUuid } from "../accounts.ts";
import { config } from "../config.ts";
import { LINEAR_TOOL_ACCESS, channelLinearScope, linearToolNames, type LinearScope } from "../linear/scope.ts";
import { channelKaneoScope, KANEO_TOOL_NAMES, type KaneoScope } from "../kaneo/scope.ts";
import { logger } from "../log.ts";
import { listConnections, mcpAvailability, providersForUser, type McpAvailability } from "../mcp/index.ts";
import { toolPrefix } from "../mcp/tools.ts";
import { channelAudience } from "../memory/access.ts";

const log = logger("IntegrationsPrompt");

export interface McpProviderState {
  name: string;
  namespace: string;
  availability: McpAvailability;
}

export interface IntegrationsState {
  linear: LinearScope | null;
  kaneo?: KaneoScope | null;
  mcp: McpProviderState[] | null;
}

function linearLine(scope: LinearScope): string {
  const names = linearToolNames(scope);
  const reads = names.filter((name) => !LINEAR_TOOL_ACCESS[name].write).join(", ");
  const writes = names.filter((name) => LINEAR_TOOL_ACCESS[name].write).join(", ");
  if (scope.kind === "dm") {
    return `- Linear: works for any project whose channel this person is a member of; pass that channel as \`channel\` to ${names.join(", ")}. Writing needs that project connected through the Linear app, otherwise the tool returns the setup step.`;
  }
  if (scope.kind === "none") {
    const why = scope.projectName ? `project ${scope.projectName} has no Linear connected` : "this channel belongs to no project";
    return `- Linear: ${why}, so there are no linear-* tools here; someone in the project can connect it with /manfrod connect in its channel.`;
  }
  const team = scope.teamName ? ` (Linear team ${scope.teamName})` : "";
  const project = `${scope.projectName ? `project ${scope.projectName}` : "this channel's project"}${team}`;
  if (scope.mode === "app")
    return `- Linear: ${project} is connected through the Linear app, so you can read and write: ${names.join(", ")}.`;
  return `- Linear: ${project} is connected with a read-only API key. Reading works (${reads}); ${writes} return the setup step until someone in the project runs /manfrod connect here and connects the Linear app.`;
}

function trackerLines(linear: LinearScope | null, kaneo: KaneoScope | null | undefined): string[] {
  const names = KANEO_TOOL_NAMES.join(", ");
  if (kaneo?.kind === "project") {
    const project = kaneo.projectName ? `project ${kaneo.projectName}` : "this channel's project";
    return [
      `- Kaneo: ${project} tracks its tasks in Kaneo (project ${kaneo.kaneoProjectName}), not in Linear; you can read and write: ${names}.`,
    ];
  }
  const lines = linear ? [linearLine(linear)] : [];
  if (kaneo?.kind === "dm")
    lines.push(
      `- Kaneo: works for any project connected to Kaneo whose channel this person is a member of; pass that channel as \`channel\` to ${names}. A project uses either Linear or Kaneo: if one says the project isn't connected, try the other.`,
    );
  if (kaneo?.kind === "none" && linear?.kind === "none" && linear.projectName)
    lines.push("- Kaneo: not connected here either; the same /manfrod connect card connects it. A project uses either Linear or Kaneo.");
  return lines;
}

function mcpLines(providers: McpProviderState[], appUrl: string): string[] {
  const named = (availability: McpAvailability) =>
    providers.filter((provider) => provider.availability === availability).map((provider) => provider.name);
  const usable = providers
    .filter((provider) => provider.availability === "usable")
    .map((provider) => `${provider.name} (${provider.namespace}__)`);
  const reconnect = named("reconnect");
  const elsewhere = named("elsewhere");
  const lines: string[] = [];
  if (usable.length > 0) {
    lines.push(
      `- MCP servers this person connected: ${usable.join(", ")}. Their tools aren't in your tool list: find them with eve__search (query "<namespace>__" lists one server's tools, or search by keyword) and call them with eve__tool. If a server shows up as unavailable, it didn't answer this turn, so say that instead of saying you can't.`,
    );
  }
  if (reconnect.length > 0) {
    lines.push(
      `- Awaiting reconnect, so their tools are unavailable: ${reconnect.join(", ")}; the person reconnects at ${appUrl}/integrations.`,
    );
  }
  if (elsewhere.length > 0) lines.push(`- Connected but turned off for this kind of conversation: ${elsewhere.join(", ")}.`);
  if (lines.length === 0) lines.push(`- MCP servers: this person has none connected; they can add them at ${appUrl}/integrations.`);
  return lines;
}

export function integrationsSection({ linear, kaneo, mcp }: IntegrationsState, appUrl: string): string {
  if (!linear && !kaneo && !mcp) return "";
  return [
    "[Your integrations in this conversation]",
    "This is what you can use in this turn. It overrides anything said earlier in this thread, in your notes or in your own earlier replies: if an earlier reply said you lacked something listed here as usable, say briefly that it's available now and use it.",
    ...trackerLines(linear, kaneo),
    ...(mcp ? mcpLines(mcp, appUrl) : []),
  ].join("\n");
}

async function mcpStates(userId: string, channel: string | null): Promise<McpProviderState[]> {
  const [providers, connections, audience] = await Promise.all([
    providersForUser(userId),
    listConnections(userId),
    channelAudience(channel),
  ]);
  return providers.map((provider) => ({
    name: provider.name,
    namespace: toolPrefix(provider),
    availability: mcpAvailability(provider, connections.get(provider.id), audience),
  }));
}

export async function integrationsPrompt(userId: string | null, channel: string | null): Promise<string> {
  try {
    const person = userId && isUuid(userId) ? userId : null;
    const [linear, kaneo, mcp] = await Promise.all([
      channel ? channelLinearScope(channel) : null,
      channel ? channelKaneoScope(channel) : null,
      person ? mcpStates(person, channel) : null,
    ]);
    return integrationsSection({ linear, kaneo, mcp }, config.appUrl);
  } catch (error) {
    log.warn(`Integrations section skipped: ${error instanceof Error ? error.message : String(error)}`);
    return "";
  }
}
