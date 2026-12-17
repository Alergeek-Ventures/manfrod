import { channelMembers } from "./api.ts";

export async function isChannelMember(channelId: string, slackUserId: string): Promise<boolean> {
  return ((await channelMembers(channelId)) ?? []).includes(slackUserId);
}
