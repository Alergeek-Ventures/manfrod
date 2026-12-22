import { getUser } from "../../lib/accounts.ts";
import { getActiveMapping } from "../../lib/memory/access.ts";
import { resolveChannel } from "../../lib/slack/api.ts";
import { isChannelMember } from "./slack.ts";

export async function trackerProjectForPerson(
  tracker: string,
  isConnected: (projectId: string) => Promise<boolean>,
  channel: string,
  userId: string | null | undefined,
): Promise<{ ok: true; projectId: string } | { ok: false; message: string }> {
  const resolved = await resolveChannel(channel.trim());
  if (!resolved.ok) return { ok: false, message: `Channel not found: ${channel}` };
  const projectId = (await getActiveMapping(resolved.id))?.projectId ?? null;
  if (!projectId || !(await isConnected(projectId)))
    return { ok: false, message: `<#${resolved.id}> has no project connected to ${tracker}.` };
  const person = userId ? await getUser(userId) : null;
  if (!person?.slackId) return { ok: false, message: `I don't know who you are, so I can't use ${tracker} for you.` };
  if (!(await isChannelMember(resolved.id, person.slackId))) {
    return {
      ok: false,
      message: `${person.name ?? person.slackId} is not a member of <#${resolved.id}>, so I can't use its ${tracker} for them.`,
    };
  }
  return { ok: true, projectId };
}
