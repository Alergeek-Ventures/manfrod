import { createHash, randomBytes } from "node:crypto";
import { and, count, desc, eq, isNull, sql } from "drizzle-orm";
import { db, tables } from "../db/index.ts";
import type { AssistantMcpToken } from "../db/schema.ts";

const { assistantMcpTokens } = tables;

export const TOKEN_PREFIX = "mfd_";
export const MAX_ACTIVE_TOKENS = 5;
export const MAX_TOKEN_NAME = 60;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_BYTES = 32;
const DISPLAY_PREFIX_CHARS = 12;
const TOKEN_LENGTH = TOKEN_PREFIX.length + Math.ceil((TOKEN_BYTES * 4) / 3);

export type TokenSummary = Pick<AssistantMcpToken, "id" | "name" | "tokenPrefix" | "lastUsedAt" | "insertedAt">;

export type CreatedToken = { ok: true; token: string; row: TokenSummary } | { ok: false; error: string };

export const generateToken = () => `${TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString("base64url")}`;

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export const looksLikeToken = (token: string) =>
  token.startsWith(TOKEN_PREFIX) && token.length === TOKEN_LENGTH && /^[A-Za-z0-9_-]+$/.test(token);

const summaryColumns = {
  id: assistantMcpTokens.id,
  name: assistantMcpTokens.name,
  tokenPrefix: assistantMcpTokens.tokenPrefix,
  lastUsedAt: assistantMcpTokens.lastUsedAt,
  insertedAt: assistantMcpTokens.insertedAt,
};

export async function createToken(userId: string, name: string): Promise<CreatedToken> {
  const trimmed = name.trim();
  if (trimmed.length < 1 || trimmed.length > MAX_TOKEN_NAME)
    return { ok: false, error: `The name must be 1 to ${MAX_TOKEN_NAME} characters.` };
  const [active] = await db
    .select({ total: count() })
    .from(assistantMcpTokens)
    .where(and(eq(assistantMcpTokens.userId, userId), isNull(assistantMcpTokens.revokedAt)));
  if ((active?.total ?? 0) >= MAX_ACTIVE_TOKENS)
    return { ok: false, error: `You can have at most ${MAX_ACTIVE_TOKENS} active tokens. Revoke one first.` };
  const token = generateToken();
  const [row] = await db
    .insert(assistantMcpTokens)
    .values({ userId, name: trimmed, tokenHash: hashToken(token), tokenPrefix: token.slice(0, DISPLAY_PREFIX_CHARS) })
    .returning(summaryColumns);
  return { ok: true, token, row: row! };
}

export async function listTokens(userId: string): Promise<TokenSummary[]> {
  return db
    .select(summaryColumns)
    .from(assistantMcpTokens)
    .where(and(eq(assistantMcpTokens.userId, userId), isNull(assistantMcpTokens.revokedAt)))
    .orderBy(desc(assistantMcpTokens.insertedAt));
}

export async function revokeToken(userId: string, id: string): Promise<boolean> {
  if (!UUID.test(id)) return false;
  const rows = await db
    .update(assistantMcpTokens)
    .set({ revokedAt: sql`timezone('UTC'::text, now())` })
    .where(and(eq(assistantMcpTokens.id, id), eq(assistantMcpTokens.userId, userId), isNull(assistantMcpTokens.revokedAt)))
    .returning({ id: assistantMcpTokens.id });
  return rows.length > 0;
}

export async function findActiveToken(token: string): Promise<Pick<AssistantMcpToken, "id" | "userId"> | null> {
  if (!looksLikeToken(token)) return null;
  const [row] = await db
    .select({ id: assistantMcpTokens.id, userId: assistantMcpTokens.userId })
    .from(assistantMcpTokens)
    .where(and(eq(assistantMcpTokens.tokenHash, hashToken(token)), isNull(assistantMcpTokens.revokedAt)))
    .limit(1);
  return row ?? null;
}

export async function touchToken(id: string): Promise<void> {
  await db
    .update(assistantMcpTokens)
    .set({ lastUsedAt: sql`timezone('UTC'::text, now())` })
    .where(eq(assistantMcpTokens.id, id));
}
