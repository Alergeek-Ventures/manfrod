import { after } from "next/server";
import { dispatchTask } from "../../../lib/kaneo/events.ts";
import { receiveWebhook } from "../../../lib/kaneo/webhook.ts";
import { logger } from "../../../lib/log.ts";

const log = logger("Kaneo.Webhook");

export async function POST(request: Request) {
  try {
    const { status, message, taskId } = await receiveWebhook(request.headers, await request.text());
    if (taskId) after(() => dispatchTask(taskId));
    return new Response(message, { status });
  } catch (error) {
    log.error(`Kaneo.Webhook: delivery ${request.headers.get("x-kaneo-delivery")} failed: ${(error as Error).message}`);
    return new Response("Failed.", { status: 500 });
  }
}
