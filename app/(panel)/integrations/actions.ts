"use server";

import { revalidatePath } from "next/cache";
import { createToken, revokeToken } from "@/lib/assistant-mcp/tokens.ts";
import { disconnectAccount as disconnectGithub } from "@/lib/github/accounts.ts";
import { disconnect as disconnectKalafiornia, loginWithPin, requestPin } from "@/lib/kalafiornia.ts";
import {
  createCustomProvider,
  deleteCustomProvider,
  disconnect,
  saveHeaderValue,
  updateCustomProvider,
  type HeaderAuthInput,
} from "@/lib/mcp/index.ts";
import { isChannelAudience, type ChannelAudience } from "@/lib/memory/access.ts";
import { requireUser } from "@/lib/web/session.ts";

export type ActionResult = { ok: boolean; message: string };

function validAvailability(availability: string[]): ChannelAudience[] | null {
  const valid = availability.filter(isChannelAudience);
  return valid.length > 0 && valid.length === availability.length ? [...new Set(valid)] : null;
}

export async function addCustomProvider(
  url: string,
  name: string,
  scope: string,
  availability: string[],
  headerAuth: HeaderAuthInput | null,
): Promise<ActionResult> {
  const user = await requireUser();
  if (url.trim() === "") return { ok: false, message: "MCP server URL is required" };
  const audiences = validAvailability(availability);
  if (!audiences) return { ok: false, message: "Pick at least one place where Manfrod can use this server" };
  try {
    await createCustomProvider(user.id, {
      url: url.trim(),
      name: name.trim() || null,
      scope: scope.trim() || null,
      availability: audiences,
      headerAuth,
    });
  } catch (error) {
    return { ok: false, message: `Could not add server: ${(error as Error).message}` };
  }
  revalidatePath("/integrations");
  return { ok: true, message: "Custom MCP server added" };
}

export async function updateCustomProviderSettings(id: string, name: string, availability: string[]): Promise<ActionResult> {
  const user = await requireUser();
  if (name.trim() === "") return { ok: false, message: "Name is required" };
  const audiences = validAvailability(availability);
  if (!audiences) return { ok: false, message: "Pick at least one place where Manfrod can use this server" };
  if (!(await updateCustomProvider(user.id, id, { name: name.trim(), availability: audiences }))) {
    return { ok: false, message: "MCP server not found" };
  }
  revalidatePath("/integrations");
  return { ok: true, message: "Settings saved" };
}

export async function saveProviderToken(id: string, value: string): Promise<ActionResult> {
  const user = await requireUser();
  try {
    await saveHeaderValue(user.id, id, value);
  } catch (error) {
    return { ok: false, message: `Could not save token: ${(error as Error).message}` };
  }
  revalidatePath("/integrations");
  return { ok: true, message: "Token saved" };
}

export async function removeCustomProvider(id: string): Promise<ActionResult> {
  const user = await requireUser();
  await deleteCustomProvider(user.id, id);
  revalidatePath("/integrations");
  return { ok: true, message: "Custom MCP server removed" };
}

export async function disconnectProvider(id: string): Promise<ActionResult> {
  const user = await requireUser();
  await disconnect(user.id, id);
  revalidatePath("/integrations");
  return { ok: true, message: "Disconnected" };
}

export async function kalafiorniaSendPin(email: string): Promise<ActionResult> {
  await requireUser();
  if (email.trim() === "") return { ok: false, message: "Email is required" };
  const result = await requestPin(email.trim());
  return result.ok ? { ok: true, message: `PIN sent to ${email}` } : { ok: false, message: `Could not send PIN: ${result.error}` };
}

export async function kalafiorniaVerifyPin(email: string, pin: string): Promise<ActionResult> {
  const user = await requireUser();
  const result = await loginWithPin(user.id, email.trim(), pin.trim());
  if (!result.ok) return { ok: false, message: "Wrong PIN, try again" };
  revalidatePath("/integrations");
  return { ok: true, message: "Kalafiornia connected" };
}

export async function kalafiorniaDisconnect(): Promise<ActionResult> {
  const user = await requireUser();
  await disconnectKalafiornia(user.id);
  revalidatePath("/integrations");
  return { ok: true, message: "Kalafiornia disconnected" };
}

export async function githubDisconnect(): Promise<ActionResult> {
  const user = await requireUser();
  if (!(await disconnectGithub(user.id))) return { ok: false, message: "GitHub is not connected" };
  revalidatePath("/integrations");
  return { ok: true, message: "GitHub disconnected" };
}

export async function createAssistantToken(name: string): Promise<ActionResult & { token?: string }> {
  const user = await requireUser();
  const created = await createToken(user.id, name);
  if (!created.ok) return { ok: false, message: created.error };
  revalidatePath("/integrations");
  return { ok: true, message: "Token created", token: created.token };
}

export async function revokeAssistantToken(id: string): Promise<ActionResult> {
  const user = await requireUser();
  if (!(await revokeToken(user.id, id))) return { ok: false, message: "Token not found" };
  revalidatePath("/integrations");
  return { ok: true, message: "Token revoked" };
}
