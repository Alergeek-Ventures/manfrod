import { afterEach, describe, expect, it, vi } from "vitest";
import { AV_CLOUD, builtinProviders, discoverMetadata } from "../../lib/mcp/index.ts";

function serve(routes: Record<string, unknown>) {
  const fetchSpy = vi.fn(async (input: string | URL) => {
    const url = String(input);
    return url in routes ? Response.json(routes[url]) : new Response("not found", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}

const SERVER_METADATA = {
  authorization_endpoint: "https://auth.example.cloud/oauth/authorize",
  token_endpoint: "https://auth.example.cloud/oauth/token",
  registration_endpoint: "https://auth.example.cloud/oauth/register",
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("discoverMetadata", () => {
  it("keeps reading the metadata at the MCP server's origin first", async () => {
    const fetchSpy = serve({ "https://firmowid.example/.well-known/oauth-authorization-server": SERVER_METADATA });
    expect(await discoverMetadata("https://firmowid.example/mcp")).toEqual({
      authorizationEndpoint: SERVER_METADATA.authorization_endpoint,
      tokenEndpoint: SERVER_METADATA.token_endpoint,
      registrationEndpoint: SERVER_METADATA.registration_endpoint,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("follows the protected resource metadata to a separate authorization server", async () => {
    serve({
      "https://mcp.example.cloud/.well-known/oauth-protected-resource/mcp": {
        resource: "https://mcp.example.cloud/mcp",
        authorization_servers: ["https://auth.example.cloud"],
      },
      "https://auth.example.cloud/.well-known/oauth-authorization-server": SERVER_METADATA,
    });
    expect(await discoverMetadata("https://mcp.example.cloud/mcp")).toMatchObject({
      tokenEndpoint: "https://auth.example.cloud/oauth/token",
      registrationEndpoint: "https://auth.example.cloud/oauth/register",
    });
  });

  it("ignores authorization servers that are not http(s) URLs", async () => {
    serve({
      "https://mcp.example.cloud/.well-known/oauth-protected-resource": { authorization_servers: ["javascript:alert(1)", 42] },
    });
    expect(await discoverMetadata("https://mcp.example.cloud/mcp")).toBeNull();
  });

  it("rejects metadata without a token endpoint", async () => {
    serve({ "https://broken.example/.well-known/oauth-authorization-server": { authorization_endpoint: "https://broken.example/a" } });
    expect(await discoverMetadata("https://broken.example/mcp")).toBeNull();
  });
});

describe("AV Cloud provider", () => {
  it("is offered only when its URL is configured, and never in client channels", () => {
    vi.stubEnv("AV_CLOUD_MCP_URL", "");
    expect(builtinProviders().some((provider) => provider.id === AV_CLOUD)).toBe(false);

    vi.stubEnv("AV_CLOUD_MCP_URL", "https://mcp.example.cloud/mcp");
    const provider = builtinProviders().find((candidate) => candidate.id === AV_CLOUD);
    expect(provider).toMatchObject({ mcpUrl: "https://mcp.example.cloud/mcp", scope: "mcp", custom: false });
    expect(provider?.availability).toEqual(["dm", "internal"]);
  });
});
