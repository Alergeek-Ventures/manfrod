import { getUser } from "../accounts.ts";
import type { User } from "../db/schema.ts";
import type { HandoffAuth } from "../inngest/runtime.ts";
import { resolveAccess } from "../memory/access.ts";
import { userAuth } from "../proactive.ts";
import { get } from "../slack/api.ts";
import { ASSISTANT_MCP_KIND } from "./constants.ts";
import { findActiveToken, touchToken } from "./tokens.ts";

export interface Caller {
  tokenId: string;
  user: User;
}

const BEARER = /^Bearer\s+(\S+)$/i;
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,64}$/;

async function slackMemberActive(slackId: string): Promise<boolean> {
  try {
    const result = await get("users.info", { user: slackId });
    if (!result.ok) return false;
    const member = result.body.user;
    return typeof member === "object" && member !== null && member.id === slackId && member.deleted === false;
  } catch {
    return false;
  }
}

export async function authenticateRequest(request: Request): Promise<Caller | null> {
  const match = BEARER.exec(request.headers.get("authorization")?.trim() ?? "");
  if (!match) return null;
  const token = await findActiveToken(match[1]!);
  if (!token) return null;
  const user = await getUser(token.userId);
  if (!user || user.banned) return null;
  if (!(await slackMemberActive(user.slackId))) return null;
  await touchToken(token.id);
  return { tokenId: token.id, user };
}

export async function callerAuth(user: User): Promise<HandoffAuth | null> {
  const dmChannel = user.slackDmChannelId;
  if (!dmChannel) return null;
  const access = await resolveAccess(user.id, dmChannel);
  return userAuth(user.id, user.slackId, {
    kind: ASSISTANT_MCP_KIND,
    channelId: dmChannel,
    readableLevels: access.readableLevels,
    writeAccess: access.writeAccess,
  });
}

export const validConversationId = (conversationId: string) => CONVERSATION_ID.test(conversationId);

export const conversationAddress = (userId: string, conversationId: string) => `assistant-mcp:${userId}:${conversationId}`;
