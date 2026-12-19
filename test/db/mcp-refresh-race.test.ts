import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
if (enabled) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

const { db, tables } = await import("../../lib/db/index.ts");
const { disconnect, ensureValidToken, getConnection, refreshToken, saveTokens } = await import("../../lib/mcp/index.ts");
const { findOrCreateBySlackId } = await import("../../lib/accounts.ts");
const { eq } = await import("drizzle-orm");

const { mcpConnections, mcpOauthClients } = tables;
const MINUTE = 60_000;

describe.skipIf(!enabled)("concurrent mcp token refresh", () => {
  const provider = `race-${randomUUID()}`;
  const server = { current: "refresh-0", issued: 0, revoked: false };
  let userId: string;

  const singleUseServer = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const presented = (init?.body as URLSearchParams).get("refresh_token");
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (server.revoked || presented !== server.current) {
      server.revoked = true;
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    server.issued += 1;
    server.current = `refresh-${server.issued}`;
    return Response.json({ access_token: `access-${server.issued}`, refresh_token: server.current, expires_in: 3600 });
  });

  beforeAll(async () => {
    userId = (await findOrCreateBySlackId(`U${randomUUID().slice(0, 10)}`, `D${randomUUID().slice(0, 10)}`)).id;
    await db.insert(mcpOauthClients).values({
      provider,
      clientId: "client",
      authorizationEndpoint: "https://oauth.test/authorize",
      tokenEndpoint: "https://oauth.test/token",
    });
  });

  beforeEach(async () => {
    Object.assign(server, { current: "refresh-0", issued: 0, revoked: false });
    singleUseServer.mockClear();
    vi.stubGlobal("fetch", singleUseServer);
    await saveTokens(userId, provider, {
      accessToken: "access-0",
      refreshToken: "refresh-0",
      expiresAt: new Date(Date.now() - 1000),
      notifiedExpiredAt: null,
    });
  });

  afterEach(() => vi.unstubAllGlobals());

  afterAll(async () => {
    await db.delete(mcpConnections).where(eq(mcpConnections.userId, userId));
    await db.delete(mcpOauthClients).where(eq(mcpOauthClients.provider, provider));
  });

  const load = async () => (await getConnection(userId, provider))!;

  it("uses a refresh token once when several runs need it at the same time", async () => {
    const stale = await load();
    const results = await Promise.all(Array.from({ length: 4 }, () => ensureValidToken(stale)));
    expect(results).toEqual(Array(4).fill({ ok: true, value: "access-1" }));
    expect(singleUseServer).toHaveBeenCalledOnce();
    expect(await load()).toMatchObject({ status: "connected", accessToken: "access-1", refreshToken: "refresh-1" });
  });

  it("refreshes again with the newest refresh token when the newer access token has expired too", async () => {
    const stale = await load();
    await refreshToken(stale);
    await saveTokens(userId, provider, { expiresAt: new Date(Date.now() - 1000) });
    expect(await refreshToken(stale)).toEqual({ ok: true, value: "access-2" });
    expect(server.revoked).toBe(false);
  });

  it("refreshes ahead of expiry only within the given margin", async () => {
    await saveTokens(userId, provider, { expiresAt: new Date(Date.now() + 20 * MINUTE) });
    expect(await ensureValidToken(await load())).toEqual({ ok: true, value: "access-0" });
    expect(await ensureValidToken(await load(), 30 * MINUTE)).toEqual({ ok: true, value: "access-1" });
  });

  it("keeps the stored tokens when the server rejects the refresh", async () => {
    server.revoked = true;
    expect(await refreshToken(await load())).toEqual({ ok: false, error: "rejected" });
    expect(await load()).toMatchObject({ accessToken: "access-0", refreshToken: "refresh-0" });
  });

  it("does not refresh a connection removed or expired meanwhile", async () => {
    const stale = await load();
    await saveTokens(userId, provider, { status: "expired", notifiedExpiredAt: new Date() });
    expect(await refreshToken(stale)).toEqual({ ok: false, error: "expired" });
    await disconnect(userId, provider);
    expect(await refreshToken(stale)).toEqual({ ok: false, error: "disconnected" });
    expect(singleUseServer).not.toHaveBeenCalled();
  });
});
