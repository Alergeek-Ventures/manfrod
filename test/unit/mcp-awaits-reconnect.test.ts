import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpConnection } from "../../lib/db/schema.ts";
import { awaitsReconnect, ensureValidToken, isTokenRejected } from "../../lib/mcp/index.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("awaitsReconnect", () => {
  const notified = new Date("2026-10-25T13:15:01Z");

  it("skips connections the user has to reconnect", () => {
    expect(awaitsReconnect({ status: "expired", notifiedExpiredAt: notified })).toBe(true);
    expect(awaitsReconnect({ status: "disconnected", notifiedExpiredAt: null })).toBe(true);
  });

  it("keeps checking live connections and expired ones the user was not told about yet", () => {
    expect(awaitsReconnect({ status: "connected", notifiedExpiredAt: null })).toBe(false);
    expect(awaitsReconnect({ status: "expired", notifiedExpiredAt: null })).toBe(false);
  });

  it("returns expired without refreshing when the connection awaits reconnect", async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const expired = {
      status: "expired",
      notifiedExpiredAt: notified,
      accessToken: "old",
      refreshToken: "old-refresh",
      expiresAt: new Date("2026-10-25T12:00:00Z"),
    } as McpConnection;

    const result = await ensureValidToken(expired);
    expect(result).toEqual({ ok: false, error: "expired" });
    expect(isTokenRejected("expired")).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();

    const disconnected = { ...expired, status: "disconnected", notifiedExpiredAt: null } as McpConnection;
    expect(await ensureValidToken(disconnected)).toEqual({ ok: false, error: "disconnected" });
  });
});
