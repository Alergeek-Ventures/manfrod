import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const undici = vi.hoisted(() => ({
  fetch: vi.fn(async () => new Response("proxied")),
  agents: [] as string[],
}));

vi.mock("undici", () => ({
  fetch: undici.fetch,
  ProxyAgent: class {
    constructor(url: string) {
      undici.agents.push(url);
    }
  },
}));

const { matchesProxyHost, mcpFetch, proxyFor } = await import("../../lib/mcp/fetch.ts");

describe("matchesProxyHost", () => {
  const patterns = ["*.mcps.example.com", "mcp.example.cloud", "example.cloud"];

  it("matches subdomains of a wildcard but not the bare or look-alike domain", () => {
    expect(matchesProxyHost("kamil.mcps.example.com", patterns)).toBe(true);
    expect(matchesProxyHost("a.b.mcps.example.com", patterns)).toBe(true);
    expect(matchesProxyHost("mcps.example.com", patterns)).toBe(false);
    expect(matchesProxyHost("evilmcps.example.com", patterns)).toBe(false);
    expect(matchesProxyHost("kamil.mcps.example.com.attacker.dev", patterns)).toBe(false);
  });

  it("matches exact hosts only exactly, ignoring case and a trailing dot", () => {
    expect(matchesProxyHost("MCP.Example.Cloud", patterns)).toBe(true);
    expect(matchesProxyHost("example.cloud.", patterns)).toBe(true);
    expect(matchesProxyHost("sub.example.cloud", patterns)).toBe(false);
    expect(matchesProxyHost("firmowid.pl", patterns)).toBe(false);
  });

  it("matches nothing without patterns", () => {
    expect(matchesProxyHost("mcp.example.cloud", [])).toBe(false);
  });
});

describe("mcpFetch", () => {
  const globalFetch = vi.fn(async () => new Response("direct"));

  beforeEach(() => {
    vi.stubGlobal("fetch", globalFetch);
    vi.stubEnv("MCP_PROXY_URL", "http://tailscale:1055");
    vi.stubEnv("MCP_PROXY_HOSTS", " *.mcps.example.com , MCP.example.cloud ");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    globalFetch.mockClear();
    undici.fetch.mockClear();
  });

  it("sends listed hosts through the proxy, ports and paths aside", async () => {
    const response = await mcpFetch("https://mcp.example.cloud:443/mcp", { method: "POST" });
    expect(await response.text()).toBe("proxied");
    expect(globalFetch).not.toHaveBeenCalled();
    expect(undici.fetch).toHaveBeenCalledWith(
      "https://mcp.example.cloud:443/mcp",
      expect.objectContaining({ method: "POST", dispatcher: expect.anything() }),
    );
    expect(undici.agents).toContain("http://tailscale:1055");
  });

  it("sends every other host directly", async () => {
    const response = await mcpFetch("https://firmowid.pl/mcp");
    expect(await response.text()).toBe("direct");
    expect(undici.fetch).not.toHaveBeenCalled();
    expect(proxyFor("https://example.cloud/oauth/token")).toBeNull();
  });

  it("never proxies without a proxy URL, even for listed hosts", async () => {
    vi.stubEnv("MCP_PROXY_URL", "");
    await mcpFetch("https://kamil.mcps.example.com/mcp");
    expect(globalFetch).toHaveBeenCalledOnce();
    expect(undici.fetch).not.toHaveBeenCalled();
  });
});
