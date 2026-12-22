import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { isSystemUser } from "../accounts.ts";
import { db, tables } from "../db/index.ts";
import type { User } from "../db/schema.ts";
import { deactivatedSlackIds } from "../slack/api.ts";
import { isChannelMember } from "../slack/membership.ts";
import { projectMembers } from "./client.ts";
import type { KaneoEvent } from "./events.ts";
import { connectionsTo, type KaneoConnection } from "./index.ts";

const { channelMappings, users } = tables;

export type Refusal = "unlinked" | "no_actor" | "unknown_person" | "not_in_channel";

export type Audience = { ok: true; person: User; channelId: string; connection: KaneoConnection } | { ok: false; reason: Refusal };

async function personFor(event: KaneoEvent, actorId: string): Promise<User | null> {
  const members = await projectMembers(event.workspaceId, event.projectId);
  if (!members.ok) throw new Error(`Kaneo members of ${event.projectId} could not be read: ${members.error}`);
  const email = members.value
    .find((member) => member.id === actorId)
    ?.email.trim()
    .toLowerCase();
  if (!email) return null;
  const matches = await db
    .select()
    .from(users)
    .where(eq(sql`lower(${users.email})`, email));
  const [person] = matches;
  if (matches.length !== 1 || person.banned || isSystemUser(person)) return null;
  return (await deactivatedSlackIds()).has(person.slackId) ? null : person;
}

async function projectChannels(connections: KaneoConnection[]) {
  const channels = await db
    .select()
    .from(channelMappings)
    .where(
      and(
        eq(channelMappings.status, "active"),
        inArray(
          channelMappings.projectId,
          connections.map((connection) => connection.projectId),
        ),
      ),
    )
    .orderBy(asc(channelMappings.insertedAt));
  const sharedWithClient = channels.filter((channel) => channel.clientId !== null);
  return sharedWithClient.length > 0 ? sharedWithClient : channels;
}

export async function audienceFor(event: KaneoEvent): Promise<Audience> {
  const connections = await connectionsTo(event.projectId);
  if (connections.length === 0) return { ok: false, reason: "unlinked" };
  if (!event.actor) return { ok: false, reason: "no_actor" };
  const person = await personFor(event, event.actor.id);
  if (!person) return { ok: false, reason: "unknown_person" };
  for (const channel of await projectChannels(connections)) {
    if (!(await isChannelMember(channel.slackChannelId, person.slackId))) continue;
    const connection = connections.find((candidate) => candidate.projectId === channel.projectId)!;
    return { ok: true, person, channelId: channel.slackChannelId, connection };
  }
  return { ok: false, reason: "not_in_channel" };
}
