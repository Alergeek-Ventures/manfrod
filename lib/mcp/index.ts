import { createHash, randomBytes } from "node:crypto";
import { and, asc, eq, inArray, isNotNull } from "drizzle-orm";
import { config } from "../config.ts";
import { db, tables } from "../db/index.ts";
import type { McpConnection, McpOauthClient } from "../db/schema.ts";
import { logger } from "../log.ts";
import { CHANNEL_AUDIENCES, isChannelAudience, type ChannelAudience } from "../memory/access.ts";
import { decrypt, encrypt } from "../vault.ts";
import { discoverName, listTools, type McpAuth, type McpResult, type RemoteTool } from "./client.ts";
import { mcpFetch } from "./fetch.ts";
import { discoverLogo } from "./logo.ts";

const { mcpConnections, mcpCustomProviders, mcpOauthClients } = tables;
const log = logger("Mcp");

export interface Provider {
  id: string;
  name: string;
  mcpUrl: string;
  mock: boolean;
  logoUrl: string | null;
  custom: boolean;
  scope: string | null;
  authHeader: string | null;
  availability: ChannelAudience[];
}

export const GMAIL = "gmail";
export const AV_CLOUD = "avcloud";
const GMAIL_SCOPES = ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.compose"];

export function builtinProviders(): Provider[] {
  return [
    {
      id: "firmowid",
      name: "Firmowid",
      mcpUrl: "https://firmowid.pl/mcp",
      mock: false,
      logoUrl: "/images/mcp/firmowid.png",
      custom: false,
      scope: "mcp",
      authHeader: null,
      availability: [...CHANNEL_AUDIENCES],
    },
    ...(config.avCloudMcpUrl
      ? [
          {
            id: AV_CLOUD,
            name: "AV Cloud",
            mcpUrl: config.avCloudMcpUrl,
            mock: false,
            logoUrl: "/images/mcp/av-cloud.png",
            custom: false,
            scope: "mcp",
            authHeader: null,
            availability: ["dm", "internal"] satisfies ChannelAudience[],
          },
        ]
      : []),
    ...(config.googleMcpClientId
      ? [
          {
            id: GMAIL,
            name: "Gmail",
            mcpUrl: "https://gmailmcp.googleapis.com/mcp/v1self",
            mock: false,
            logoUrl: "/images/mcp/gmail.png",
            custom: false,
            scope: GMAIL_SCOPES.join(" "),
            authHeader: null,
            availability: ["dm", "internal"] satisfies ChannelAudience[],
          },
        ]
      : []),
  ];
}

export async function listCustomProviders(userId: string) {
  return db.select().from(mcpCustomProviders).where(eq(mcpCustomProviders.userId, userId)).orderBy(asc(mcpCustomProviders.insertedAt));
}

export async function providersForUser(userId: string): Promise<Provider[]> {
  const custom = await listCustomProviders(userId);
  return [
    ...builtinProviders(),
    ...custom.map((provider) => ({
      id: provider.id,
      name: provider.name ?? provider.url,
      mcpUrl: provider.url,
      mock: false,
      logoUrl: provider.logoUrl,
      custom: true,
      scope: provider.scope,
      authHeader: provider.authHeader,
      availability: provider.availability.filter(isChannelAudience),
    })),
  ];
}

export async function getProviderForUser(userId: string, id: string): Promise<Provider | null> {
  return (await providersForUser(userId)).find((provider) => provider.id === id) ?? null;
}

export interface HeaderAuthInput {
  header: string;
  value: string;
}

export interface CustomProviderInput {
  url: string;
  name?: string | null;
  scope?: string | null;
  availability?: ChannelAudience[];
  headerAuth?: HeaderAuthInput | null;
}

export function headerAuth({ header, value }: HeaderAuthInput): { header: string; value: string } {
  const name = header.trim();
  const trimmed = value.trim();
  if (!/^[A-Za-z0-9-]+$/.test(name)) throw new Error("header: use a plain header name like Authorization or X-API-Key");
  if (trimmed === "") throw new Error("value: the token is required");
  const bare = name.toLowerCase() === "authorization" && !/\s/.test(trimmed);
  return { header: name, value: bare ? `Bearer ${trimmed}` : trimmed };
}

async function verifyHeaderAuth(url: string, auth: McpAuth): Promise<void> {
  const check = await listTools(url, auth);
  if (!check.ok && check.error === "unauthorized") throw new Error("the server rejected this token");
}

export async function createCustomProvider(
  userId: string,
  { url, name = null, scope = null, availability, headerAuth: header = null }: CustomProviderInput,
) {
  if (!/^https?:\/\//.test(url)) throw new Error("url: must be a valid http(s) URL");
  const auth = header ? headerAuth(header) : null;
  if (auth) await verifyHeaderAuth(url, auth);
  const presentName = name && name !== "" ? name : null;
  const [provider] = await db
    .insert(mcpCustomProviders)
    .values({
      userId,
      url,
      name: presentName,
      scope: auth || !scope ? null : scope,
      authHeader: auth?.header ?? null,
      availability,
    })
    .returning();
  if (auth) await storeHeaderValue(userId, provider.id, auth.value);
  const [discoveredName, logoUrl] = await Promise.all([discoverName(url, auth), discoverLogo(url)]);
  const updates: Record<string, string> = {};
  const resolvedName = presentName ?? discoveredName;
  if (resolvedName) updates.name = resolvedName;
  if (logoUrl) updates.logoUrl = logoUrl;
  if (Object.keys(updates).length === 0) return provider;
  const [updated] = await db.update(mcpCustomProviders).set(updates).where(eq(mcpCustomProviders.id, provider.id)).returning();
  return updated;
}

const logoAttempts = new Set<string>();

export async function discoverMissingLogos(providers: Provider[]): Promise<void> {
  for (const provider of providers) {
    if (!provider.custom || provider.logoUrl || logoAttempts.has(provider.id)) continue;
    logoAttempts.add(provider.id);
    const logoUrl = await discoverLogo(provider.mcpUrl);
    if (logoUrl) await db.update(mcpCustomProviders).set({ logoUrl }).where(eq(mcpCustomProviders.id, provider.id));
  }
}

export async function updateCustomProvider(
  userId: string,
  id: string,
  { name, availability }: { name: string; availability: ChannelAudience[] },
): Promise<boolean> {
  const updated = await db
    .update(mcpCustomProviders)
    .set({ name, availability, updatedAt: new Date() })
    .where(and(eq(mcpCustomProviders.userId, userId), eq(mcpCustomProviders.id, id)))
    .returning({ id: mcpCustomProviders.id });
  return updated.length > 0;
}

export async function deleteCustomProvider(userId: string, id: string): Promise<boolean> {
  const [provider] = await db
    .select()
    .from(mcpCustomProviders)
    .where(and(eq(mcpCustomProviders.userId, userId), eq(mcpCustomProviders.id, id)))
    .limit(1);
  if (!provider) return false;
  await disconnect(userId, id);
  await db.delete(mcpOauthClients).where(eq(mcpOauthClients.provider, id));
  await db.delete(mcpCustomProviders).where(eq(mcpCustomProviders.id, id));
  return true;
}

const decryptOrNull = (value: Buffer | null) => (value ? decrypt(value) : null);

function encryptedTokens(attrs: { accessToken?: string | null; refreshToken?: string | null }) {
  const values: Partial<McpConnection> = {};
  if (attrs.accessToken !== undefined) {
    values.accessToken = null;
    values.accessTokenEncrypted = attrs.accessToken ? encrypt(attrs.accessToken) : null;
  }
  if (attrs.refreshToken !== undefined) {
    values.refreshToken = null;
    values.refreshTokenEncrypted = attrs.refreshToken ? encrypt(attrs.refreshToken) : null;
  }
  return values;
}

function withPlainTokens(row: McpConnection): McpConnection {
  return {
    ...row,
    accessToken: row.accessToken ?? decryptOrNull(row.accessTokenEncrypted),
    refreshToken: row.refreshToken ?? decryptOrNull(row.refreshTokenEncrypted),
  };
}

async function encryptLegacyTokens(row: McpConnection): Promise<McpConnection> {
  const plain = withPlainTokens(row);
  if (row.accessToken !== null || row.refreshToken !== null) {
    await db.update(mcpConnections).set(encryptedTokens(plain)).where(eq(mcpConnections.id, row.id));
  }
  return plain;
}

export async function listConnections(userId: string): Promise<Map<string, McpConnection>> {
  const rows = (await db.select().from(mcpConnections).where(eq(mcpConnections.userId, userId))).map(withPlainTokens);
  return new Map(rows.map((row) => [row.provider, row]));
}

export async function getConnection(userId: string, provider: string): Promise<McpConnection | null> {
  const [row] = await db
    .select()
    .from(mcpConnections)
    .where(and(eq(mcpConnections.userId, userId), eq(mcpConnections.provider, provider)))
    .limit(1);
  return row ? withPlainTokens(row) : null;
}

export async function listConnectionsForProvider(provider: string, status = "connected"): Promise<McpConnection[]> {
  const rows = await db
    .select()
    .from(mcpConnections)
    .where(and(eq(mcpConnections.provider, provider), eq(mcpConnections.status, status)));
  return rows.map(withPlainTokens);
}

export async function listAllConnectionsWithProvider(): Promise<{ connection: McpConnection; provider: Provider }[]> {
  const rows = await Promise.all(
    (
      await db
        .select()
        .from(mcpConnections)
        .where(inArray(mcpConnections.status, ["connected", "expired"]))
    ).map(encryptLegacyTokens),
  );
  const result: { connection: McpConnection; provider: Provider }[] = [];
  for (const connection of rows) {
    const provider = await getProviderForUser(connection.userId, connection.provider);
    if (provider) result.push({ connection, provider });
  }
  return result;
}

export type TokenAttrs = Partial<
  Pick<McpConnection, "accessToken" | "refreshToken" | "expiresAt" | "scope" | "status" | "notifiedExpiredAt">
>;

export async function saveTokens(userId: string, provider: string, attrs: TokenAttrs): Promise<McpConnection> {
  const { accessToken, refreshToken, ...rest } = attrs;
  const values = { status: "connected", ...rest, ...encryptedTokens({ accessToken, refreshToken }) };
  const existing = await getConnection(userId, provider);
  if (existing) {
    const [updated] = await db.update(mcpConnections).set(values).where(eq(mcpConnections.id, existing.id)).returning();
    return withPlainTokens(updated);
  }
  const [created] = await db
    .insert(mcpConnections)
    .values({ userId, provider, ...values })
    .returning();
  return withPlainTokens(created);
}

async function storeHeaderValue(userId: string, provider: string, value: string): Promise<void> {
  const values = { status: "connected", headerValue: encrypt(value), notifiedExpiredAt: null };
  await db
    .insert(mcpConnections)
    .values({ userId, provider, ...values })
    .onConflictDoUpdate({ target: [mcpConnections.userId, mcpConnections.provider], set: { ...values, updatedAt: new Date() } });
  invalidateTools(userId, provider);
}

export async function saveHeaderValue(userId: string, providerId: string, value: string): Promise<void> {
  const provider = await getProviderForUser(userId, providerId);
  if (!provider?.authHeader) throw new Error("this server does not use a header token");
  const auth = headerAuth({ header: provider.authHeader, value });
  await verifyHeaderAuth(provider.mcpUrl, auth);
  await storeHeaderValue(userId, providerId, auth.value);
}

export interface HeaderTokenSummary {
  providerId: string;
  name: string;
  header: string;
  host: string;
  updatedAt: Date;
}

export async function listHeaderTokens(userId: string): Promise<HeaderTokenSummary[]> {
  const providers = new Map(
    (await providersForUser(userId)).filter((provider) => provider.authHeader).map((provider) => [provider.id, provider]),
  );
  if (providers.size === 0) return [];
  const rows = await db
    .select({ provider: mcpConnections.provider, updatedAt: mcpConnections.updatedAt })
    .from(mcpConnections)
    .where(and(eq(mcpConnections.userId, userId), isNotNull(mcpConnections.headerValue)));
  return rows.flatMap((row) => {
    const provider = providers.get(row.provider);
    if (!provider) return [];
    return [
      {
        providerId: provider.id,
        name: provider.name,
        header: provider.authHeader!,
        host: new URL(provider.mcpUrl).hostname,
        updatedAt: row.updatedAt,
      },
    ];
  });
}

export function connectionHeaderAuth(provider: Provider, connection: McpConnection): McpAuth | null {
  if (!provider.authHeader || !connection.headerValue) return null;
  return { header: provider.authHeader, value: decrypt(connection.headerValue) };
}

export async function markExpired(connection: McpConnection): Promise<McpConnection> {
  if (connection.status === "expired") return connection;
  const [updated] = await db.update(mcpConnections).set({ status: "expired" }).where(eq(mcpConnections.id, connection.id)).returning();
  return withPlainTokens(updated);
}

export async function markNotified(connection: McpConnection): Promise<void> {
  await db.update(mcpConnections).set({ notifiedExpiredAt: new Date() }).where(eq(mcpConnections.id, connection.id));
}

export async function disconnect(userId: string, provider: string): Promise<void> {
  await db.delete(mcpConnections).where(and(eq(mcpConnections.userId, userId), eq(mcpConnections.provider, provider)));
}

const REJECTED_TOKEN_ERRORS = new Set(["rejected", "expired", "no_token", "no_refresh_token", "client_not_registered"]);

export const isTokenRejected = (error: string) => REJECTED_TOKEN_ERRORS.has(error);

export const awaitsReconnect = (connection: Pick<McpConnection, "status" | "notifiedExpiredAt">) =>
  connection.status === "disconnected" || (connection.status === "expired" && connection.notifiedExpiredAt !== null);

export type McpAvailability = "usable" | "reconnect" | "elsewhere" | "none";

export function mcpAvailability(
  provider: Pick<Provider, "mock" | "availability">,
  connection: Pick<McpConnection, "status" | "notifiedExpiredAt"> | null | undefined,
  audience: ChannelAudience,
): McpAvailability {
  if (provider.mock || !connection) return "none";
  if (!provider.availability.includes(audience)) return "elsewhere";
  return awaitsReconnect(connection) ? "reconnect" : "usable";
}

const TOKEN_MARGIN_MS = 60_000;

const expiresWithin = ({ expiresAt }: Pick<McpConnection, "expiresAt">, marginMs: number) =>
  expiresAt !== null && expiresAt.getTime() - Date.now() < marginMs;

export async function ensureValidToken(connection: McpConnection, marginMs = TOKEN_MARGIN_MS): Promise<McpResult<string>> {
  if (awaitsReconnect(connection)) {
    return { ok: false, error: connection.status === "disconnected" ? "disconnected" : "expired" };
  }
  if (!connection.accessToken) return { ok: false, error: "no_token" };
  if (expiresWithin(connection, marginMs)) return refreshToken(connection);
  return { ok: true, value: connection.accessToken };
}

export async function refreshToken(connection: McpConnection): Promise<McpResult<string>> {
  if (!connection.refreshToken) return { ok: false, error: "no_refresh_token" };
  const client = await getOauthClient(connection.provider);
  if (!client) return { ok: false, error: "client_not_registered" };
  // Refresh tokens are single-use: a second use makes the server revoke the whole connection.
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(mcpConnections).where(eq(mcpConnections.id, connection.id)).for("update");
    if (!row) return { ok: false, error: "disconnected" };
    const latest = withPlainTokens(row);
    if (awaitsReconnect(latest)) return { ok: false, error: latest.status };
    const refreshedMeanwhile = latest.accessToken !== connection.accessToken && !expiresWithin(latest, TOKEN_MARGIN_MS);
    if (latest.accessToken && refreshedMeanwhile) return { ok: true, value: latest.accessToken };
    if (!latest.refreshToken) return { ok: false, error: "no_refresh_token" };
    const tokens = await requestRefresh(client, latest.refreshToken);
    if (!tokens.ok) return tokens;
    const { accessToken, refreshToken: rotated, expiresIn } = tokens.value;
    await tx
      .update(mcpConnections)
      .set({
        ...encryptedTokens({ accessToken, refreshToken: rotated ?? latest.refreshToken }),
        expiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000) : null,
        status: "connected",
        notifiedExpiredAt: null,
      })
      .where(eq(mcpConnections.id, row.id));
    return { ok: true, value: accessToken };
  });
}

type OauthClient = Pick<McpOauthClient, "clientId" | "clientSecret" | "authorizationEndpoint" | "tokenEndpoint"> & {
  authorizeParams?: Record<string, string>;
};

function preregisteredClient(provider: string): OauthClient | null {
  if (provider !== GMAIL || !config.googleMcpClientId) return null;
  return {
    clientId: config.googleMcpClientId,
    clientSecret: config.googleMcpClientSecret ?? null,
    authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenEndpoint: "https://oauth2.googleapis.com/token",
    authorizeParams: { access_type: "offline", prompt: "consent" },
  };
}

export async function getOauthClient(provider: string): Promise<OauthClient | null> {
  const preregistered = preregisteredClient(provider);
  if (preregistered) return preregistered;
  const [client] = await db.select().from(mcpOauthClients).where(eq(mcpOauthClients.provider, provider)).limit(1);
  return client ?? null;
}

interface Metadata {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
}

async function fetchJson(url: string): Promise<Record<string, unknown> | null> {
  try {
    const response = await mcpFetch(url, { signal: AbortSignal.timeout(10_000) });
    if (response.status !== 200) {
      await response.body?.cancel();
      return null;
    }
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function fetchMetadata(url: string): Promise<Metadata | null> {
  const body = await fetchJson(url);
  if (typeof body?.authorization_endpoint !== "string" || typeof body.token_endpoint !== "string") return null;
  return {
    authorizationEndpoint: body.authorization_endpoint,
    tokenEndpoint: body.token_endpoint,
    registrationEndpoint: typeof body.registration_endpoint === "string" ? body.registration_endpoint : null,
  };
}

function wellKnown(url: string, name: string): string {
  const { origin, pathname } = new URL(url);
  const path = pathname.replace(/\/+$/, "");
  return `${origin}/.well-known/${name}${path}`;
}

async function metadataAt(issuer: string): Promise<Metadata | null> {
  const origin = new URL(issuer).origin;
  const candidates = new Set([
    wellKnown(issuer, "oauth-authorization-server"),
    `${origin}/.well-known/oauth-authorization-server`,
    `${origin}/.well-known/openid-configuration`,
  ]);
  for (const candidate of candidates) {
    const metadata = await fetchMetadata(candidate);
    if (metadata) return metadata;
  }
  return null;
}

async function protectedResourceIssuer(mcpUrl: string): Promise<string | null> {
  const candidates = new Set([
    wellKnown(mcpUrl, "oauth-protected-resource"),
    `${new URL(mcpUrl).origin}/.well-known/oauth-protected-resource`,
  ]);
  for (const candidate of candidates) {
    const servers = (await fetchJson(candidate))?.authorization_servers;
    const issuer = Array.isArray(servers) ? servers.find((server) => typeof server === "string" && /^https?:\/\//.test(server)) : null;
    if (issuer) return issuer as string;
  }
  return null;
}

export async function discoverMetadata(mcpUrl: string): Promise<Metadata | null> {
  const atOrigin = await metadataAt(new URL(mcpUrl).origin);
  if (atOrigin) return atOrigin;
  const issuer = await protectedResourceIssuer(mcpUrl);
  return issuer ? metadataAt(issuer) : null;
}

async function ensureClient(provider: string, mcpUrl: string, redirectUri: string): Promise<McpResult<OauthClient>> {
  const existing = await getOauthClient(provider);
  if (existing) return { ok: true, value: existing };

  const metadata = await discoverMetadata(mcpUrl);
  if (!metadata) return { ok: false, error: "discovery_failed" };
  if (!metadata.registrationEndpoint) return { ok: false, error: "no_dynamic_registration" };

  const response = await mcpFetch(metadata.registrationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Manfrod",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    signal: AbortSignal.timeout(10_000),
  }).catch((error: Error) => error);

  if (response instanceof Error) return { ok: false, error: response.message };
  if (response.status !== 200 && response.status !== 201) {
    log.error(`Mcp.OAuth: client registration rejected for ${provider}: HTTP ${response.status}`);
    return { ok: false, error: `registration_rejected_${response.status}` };
  }
  const body = (await response.json()) as Record<string, string>;
  const [client] = await db
    .insert(mcpOauthClients)
    .values({
      provider,
      clientId: body.client_id,
      clientSecret: body.client_secret ?? null,
      authorizationEndpoint: metadata.authorizationEndpoint,
      tokenEndpoint: metadata.tokenEndpoint,
      registrationEndpoint: metadata.registrationEndpoint,
    })
    .onConflictDoNothing({ target: mcpOauthClients.provider })
    .returning();
  return { ok: true, value: client ?? (await getOauthClient(provider))! };
}

export async function authorizeUrl(
  provider: string,
  mcpUrl: string,
  redirectUri: string,
  scope: string | null,
): Promise<McpResult<{ url: string; codeVerifier: string; state: string }>> {
  const client = await ensureClient(provider, mcpUrl, redirectUri);
  if (!client.ok) return client;

  const codeVerifier = randomBytes(64).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  const state = randomBytes(24).toString("base64url");
  const params = new URLSearchParams({
    response_type: "code",
    client_id: client.value.clientId,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state,
  });
  if (scope) params.set("scope", scope);
  for (const [key, value] of Object.entries(client.value.authorizeParams ?? {})) params.set(key, value);
  return { ok: true, value: { url: `${client.value.authorizationEndpoint}?${params}`, codeVerifier, state } };
}

export interface Tokens {
  accessToken: string;
  refreshToken: string | null;
  expiresIn: number | null;
  scope: string | null;
}

async function postToken(client: OauthClient, form: Record<string, string>): Promise<McpResult<Tokens>> {
  const body = new URLSearchParams(form);
  if (client.clientSecret) body.set("client_secret", client.clientSecret);
  const response = await mcpFetch(client.tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(10_000),
  }).catch((error: Error) => error);
  if (response instanceof Error) return { ok: false, error: response.message };
  if (response.status === 400 || response.status === 401) {
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    log.warn(`Mcp.OAuth: token request rejected: HTTP ${response.status} ${body?.error ?? ""}`.trim());
    return { ok: false, error: "rejected" };
  }
  if (response.status !== 200) {
    log.error(`Mcp.OAuth: token request failed: HTTP ${response.status}`);
    return { ok: false, error: `token_request_failed_${response.status}` };
  }
  const json = (await response.json()) as Record<string, any>;
  return {
    ok: true,
    value: {
      accessToken: json.access_token,
      refreshToken: json.refresh_token ?? null,
      expiresIn: json.expires_in ?? null,
      scope: json.scope ?? null,
    },
  };
}

export async function exchangeCode(provider: string, code: string, codeVerifier: string, redirectUri: string) {
  const client = await getOauthClient(provider);
  if (!client) return { ok: false as const, error: "client_not_registered" };
  return postToken(client, {
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
    client_id: client.clientId,
    code_verifier: codeVerifier,
  });
}

const requestRefresh = (client: OauthClient, token: string) =>
  postToken(client, { grant_type: "refresh_token", refresh_token: token, client_id: client.clientId });

const toolCache = new Map<string, { tools: RemoteTool[]; expiresAt: number }>();
const TOOL_CACHE_TTL_MS = 5 * 60 * 1000;

export async function cachedTools(userId: string, provider: Provider, auth: McpAuth): Promise<McpResult<RemoteTool[]>> {
  const key = `${userId}:${provider.id}`;
  const cached = toolCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return { ok: true, value: cached.tools };
  const result = await listTools(provider.mcpUrl, auth);
  if (result.ok) toolCache.set(key, { tools: result.value, expiresAt: Date.now() + TOOL_CACHE_TTL_MS });
  return result;
}

export function invalidateTools(userId: string, providerId: string): void {
  toolCache.delete(`${userId}:${providerId}`);
}
