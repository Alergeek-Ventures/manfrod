import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
if (enabled) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

const { db, tables } = await import("../../lib/db/index.ts");
const { findOrCreateBySlackId } = await import("../../lib/accounts.ts");
const { privateLevel } = await import("../../lib/memory/access.ts");
const { createNode, updateNodeAs, updateSoul } = await import("../../lib/memory/nodes.ts");

const EMBEDDING = Array.from({ length: 1024 }, () => 0.1);
const person = () => findOrCreateBySlackId(`U${randomUUID().slice(0, 10)}`, `D${randomUUID().slice(0, 10)}`);
const note = (userId: string, access: string[]) => createNode(userId, access, { content: "Old text", embedding: EMBEDDING });
const contentOf = async (id: string) =>
  (await db.select({ content: tables.nodes.content }).from(tables.nodes).where(eq(tables.nodes.id, id)))[0].content;

describe.skipIf(!enabled)("updateNodeAs", () => {
  it("lets a teammate with internal access edit a team note, keeping its owner and access", async () => {
    const [owner, teammate] = await Promise.all([person(), person()]);
    const team = await note(owner.id, ["internal"]);
    const result = await updateNodeAs({ userId: teammate.id, readableLevels: ["internal"] }, team.id, { content: "New text" });
    expect(result).toMatchObject({ ok: true, node: { id: team.id, userId: owner.id, access: ["internal"], content: "New text" } });
    expect(await contentOf(team.id)).toBe("New text");
  });

  it("refuses unreadable notes, other people's notes in a client channel and souls", async () => {
    const [owner, other] = await Promise.all([person(), person()]);
    const secret = await note(owner.id, [privateLevel(owner.id)]);
    const client = await note(owner.id, ["external/acme"]);
    const soul = await updateSoul(owner.id, "Manfrod for the owner", EMBEDDING);
    const change = { content: "Hacked" };

    expect(await updateNodeAs({ userId: other.id, readableLevels: ["internal"] }, secret.id, change)).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(await updateNodeAs({ userId: other.id, readableLevels: ["external/acme"] }, client.id, change)).toEqual({
      ok: false,
      error: "forbidden",
    });
    expect(await updateNodeAs({ userId: owner.id, readableLevels: [privateLevel(owner.id)] }, soul.id, change)).toEqual({
      ok: false,
      error: "soul",
    });
    expect(await contentOf(secret.id)).toBe("Old text");
    expect(await contentOf(client.id)).toBe("Old text");
    expect(await contentOf(soul.id)).toBe("Manfrod for the owner");
  });
});
