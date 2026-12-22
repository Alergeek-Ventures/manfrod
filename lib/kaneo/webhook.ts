import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { config } from "../config.ts";
import { logger } from "../log.ts";
import { KANEO_EVENTS, type KaneoEvent, recordEvent } from "./events.ts";

const log = logger("Kaneo.Webhook");
const MAX_AGE_SECONDS = 5 * 60;

const identified = z.object({ id: z.string().min(1) });
const deliverySchema = z.object({
  id: z.string().min(1),
  event: z.enum(KANEO_EVENTS),
  createdAt: z.iso.datetime({ offset: true }),
  workspace: identified,
  project: identified,
  task: identified,
  actor: identified.extend({ name: z.string().nullable(), isApp: z.boolean() }).nullable(),
  comment: identified.extend({ content: z.string().nullable() }).nullable(),
});

export function verifyKaneoSignature(secret: string, headers: Headers, body: string, now = Date.now()): boolean {
  const timestamp = headers.get("x-kaneo-timestamp");
  const signature = headers.get("x-kaneo-signature");
  if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > MAX_AGE_SECONDS) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`);
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

export interface WebhookResult {
  status: number;
  message: string;
  taskId?: string;
}

export async function receiveWebhook(headers: Headers, body: string, now = Date.now()): Promise<WebhookResult> {
  const secret = config.kaneoWebhookSecret;
  if (!config.kaneoApiKey || !secret) return { status: 503, message: "The Kaneo app is not configured." };
  if (!verifyKaneoSignature(secret, headers, body, now)) return { status: 401, message: "Invalid signature." };

  const json = parseJson(body);
  const name = (json as { event?: unknown } | null)?.event;
  if (typeof name === "string" && !KANEO_EVENTS.includes(name as KaneoEvent["event"])) return { status: 200, message: "Ignored." };
  const parsed = deliverySchema.safeParse(json);
  if (!parsed.success) {
    log.warn(`Kaneo.Webhook: unreadable delivery ${headers.get("x-kaneo-delivery")}: ${z.prettifyError(parsed.error)}`);
    return { status: 400, message: "Invalid payload." };
  }
  const { id, event, createdAt, workspace, project, task, actor, comment } = parsed.data;
  if (actor?.isApp) return { status: 200, message: "Ignored." };

  const recorded = await recordEvent({
    id,
    event,
    createdAt,
    workspaceId: workspace.id,
    projectId: project.id,
    taskId: task.id,
    actor: actor && { id: actor.id, name: actor.name ?? "?" },
    comment: comment && { id: comment.id, content: comment.content ?? "" },
  });
  return recorded ? { status: 202, message: "Accepted.", taskId: task.id } : { status: 200, message: "Already received." };
}
