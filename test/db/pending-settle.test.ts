import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
if (enabled) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

const { addOp, flagMessage, settleMessage, take } = await import("../../lib/memory/pending.ts");

const channel = () => `D${randomUUID().slice(0, 10)}`;

describe.skipIf(!enabled)("settleMessage", () => {
  it("keeps a note queued before the message was settled", async () => {
    const id = channel();
    await flagMessage(id, "1.0", "create_memory", { content: "Keep me" });
    await settleMessage(id, "1.0");
    expect((await take(id, "1.0")).flag).toEqual({ action: "create_memory", content: "Keep me" });
  });

  it("lets a note queued afterwards replace the settled state", async () => {
    const id = channel();
    await settleMessage(id, "1.0");
    await flagMessage(id, "1.0", "create_memory", { content: "Keep me" });
    expect((await take(id, "1.0")).flag).toEqual({ action: "create_memory", content: "Keep me" });
  });

  it("settles a message that only has queued operations and keeps them", async () => {
    const id = channel();
    const op = { op: "link" as const, a: "a", b: "b", user_id: "u" };
    await addOp(id, "1.0", op);
    await settleMessage(id, "1.0");
    expect(await take(id, "1.0")).toEqual({ flag: { action: "ignore" }, ops: [op] });
  });
});
