import { ProxyAgent, fetch as proxiedFetch } from "undici";
import { config } from "../config.ts";

let proxy: { url: string; agent: ProxyAgent } | null = null;

export function matchesProxyHost(hostname: string, patterns: readonly string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return patterns.some((pattern) => (pattern.startsWith("*.") ? host.endsWith(pattern.slice(1)) : host === pattern));
}

export function proxyFor(url: string): string | null {
  const proxyUrl = config.mcpProxyUrl;
  if (!proxyUrl) return null;
  return matchesProxyHost(new URL(url).hostname, config.mcpProxyHosts) ? proxyUrl : null;
}

export async function mcpFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const proxyUrl = proxyFor(url);
  if (!proxyUrl) return fetch(url, init);
  if (proxy?.url !== proxyUrl) proxy = { url: proxyUrl, agent: new ProxyAgent(proxyUrl) };
  const response = await proxiedFetch(url, { ...(init as Parameters<typeof proxiedFetch>[1]), dispatcher: proxy.agent });
  return response as unknown as Response;
}
