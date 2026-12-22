export interface MsgCtx {
  channel: string | null;
  ts: string | null;
  threadTs: string | null;
  slackUserId: string | null;
}

export interface ToolCtx {
  userId: string;
  readableLevels: string[];
  writeAccess: string[];
  msgCtx: MsgCtx;
  kind: string;
  sessionKey: string | null;
  findingId: string | null;
  taskId: string | null;
  capabilityRequestId: string | null;
  recurringReminderId: string | null;
  kaneoTicket: string | null;
  avSessionLimit?: string | null;
}

type Attributes = Readonly<Record<string, string | readonly string[]>>;

interface AuthLike {
  readonly attributes: Attributes;
  readonly principalId: string;
}

interface SessionLike {
  readonly session: {
    readonly id?: string;
    readonly turn?: { readonly id: string };
    readonly auth: { readonly current: AuthLike | null; readonly initiator: AuthLike | null };
  };
}

const str = (attributes: Attributes, key: string): string | null => {
  const value = attributes[key];
  return typeof value === "string" && value !== "" ? value : null;
};

const list = (attributes: Attributes, key: string): string[] => {
  const value = attributes[key];
  if (Array.isArray(value)) return [...value];
  if (typeof value === "string" && value !== "") return [value];
  return [];
};

export function toolCtxFromAuth(auth: AuthLike | null): ToolCtx {
  const attributes: Attributes = auth?.attributes ?? {};
  const channel = str(attributes, "channelId");
  const threadTs = str(attributes, "threadTs");
  return {
    userId: str(attributes, "userId") ?? auth?.principalId ?? "",
    readableLevels: list(attributes, "readableLevels"),
    writeAccess: list(attributes, "writeAccess"),
    msgCtx: {
      channel,
      ts: str(attributes, "messageTs"),
      threadTs,
      slackUserId: str(attributes, "slackUserId"),
    },
    kind: str(attributes, "kind") ?? "slack",
    sessionKey: channel && threadTs ? `${channel}:${threadTs}` : null,
    findingId: str(attributes, "selfReviewFindingId"),
    taskId: str(attributes, "taskId"),
    capabilityRequestId: str(attributes, "capabilityRequestId"),
    recurringReminderId: str(attributes, "recurringReminderId"),
    kaneoTicket: str(attributes, "kaneoTicket"),
    avSessionLimit: str(attributes, "avSessionLimit"),
  };
}

export const PROACTIVE_ATTRIBUTES = {
  flag: "proactive",
  key: "proactiveKey",
  titleSource: "proactiveTitleSource",
  titleInOwnLanguage: "proactiveTitleOwnLanguage",
  uncapped: "proactiveUncapped",
} as const;

export interface ProactiveRun {
  key: string | null;
  titleSource: string | null;
  titleInOwnLanguage: boolean;
  capped: boolean;
}

export function proactiveRunFromAuth(auth: AuthLike | null): ProactiveRun | null {
  const attributes: Attributes = auth?.attributes ?? {};
  if (str(attributes, PROACTIVE_ATTRIBUTES.flag) === null) return null;
  return {
    key: str(attributes, PROACTIVE_ATTRIBUTES.key),
    titleSource: str(attributes, PROACTIVE_ATTRIBUTES.titleSource),
    titleInOwnLanguage: str(attributes, PROACTIVE_ATTRIBUTES.titleInOwnLanguage) !== null,
    capped: str(attributes, PROACTIVE_ATTRIBUTES.uncapped) === null,
  };
}

export function proactiveRun(ctx: SessionLike): ProactiveRun | null {
  return proactiveRunFromAuth(ctx.session.auth.current ?? ctx.session.auth.initiator);
}

export const runIdOf = (ctx: SessionLike) => `${ctx.session.id ?? ""}:${ctx.session.turn?.id ?? ""}`;

export const isBackgroundKind = (kind: string) => ["skill_channel", "skill_user", "self_review"].includes(kind);

export const TASK_KIND = "task";

export function toolCtx(ctx: SessionLike): ToolCtx {
  return toolCtxFromAuth(ctx.session.auth.current ?? ctx.session.auth.initiator);
}

export interface SlackThreadState {
  channelId?: string | null;
  threadTs?: string | null;
}

export function turnThread(tool: ToolCtx, state: SlackThreadState = {}): { channel: string | null; threadTs: string | null } {
  return { channel: state.channelId ?? tool.msgCtx.channel, threadTs: state.threadTs ?? tool.msgCtx.threadTs };
}

export function flaggable(msgCtx: MsgCtx): { channel: string; ts: string } | null {
  return msgCtx.channel && msgCtx.ts ? { channel: msgCtx.channel, ts: msgCtx.ts } : null;
}
