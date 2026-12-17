import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
if (enabled) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

const { db, tables } = await import("../../lib/db/index.ts");
const { findOrCreateBySlackId } = await import("../../lib/accounts.ts");
const { privateLevel } = await import("../../lib/memory/access.ts");
const { localToday } = await import("../../lib/time.ts");
const { createNode, getNodeById, getTimeBoundNodesByAccess, markProcessed, markTimeChecked, updateNodeAs, updateSoul } =
  await import("../../lib/memory/nodes.ts");

const { fitContext } = await import("../../lib/memory/search.ts");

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

describe.skipIf(!enabled)("note dates", () => {
  it("shows when the content was written or edited, not when the row was last touched", async () => {
    const owner = await person();
    const { id } = await note(owner.id, ["internal"]);
    await db
      .update(tables.nodes)
      .set({ insertedAt: new Date("2025-03-01T23:30:00Z") })
      .where(eq(tables.nodes.id, id));
    await markProcessed(owner.id, id);
    const actor = { userId: owner.id, readableLevels: ["internal"] };
    const line = async () => fitContext([(await getNodeById(id))!]).lines[0];

    expect((await getNodeById(id))!.updatedAt.getFullYear()).toBeGreaterThan(2025);
    expect(await line()).toBe(`- [${id}] (2025-03-02) Old text`);
    await updateNodeAs(actor, id, { content: "Old text" });
    expect(await line()).toContain("(2025-03-02)");
    await updateNodeAs(actor, id, { content: "New text" });
    expect(await line()).toBe(`- [${id}] (${localToday()}) New text`);
  });
});

describe.skipIf(!enabled)("getTimeBoundNodesByAccess", () => {
  it("takes never-checked notes first, past dates ahead among them, then the longest unchecked", async () => {
    const owner = await person();
    const access = [privateLevel(owner.id)];
    const make = async (content: string, checkedAt: string | null) => {
      const { id } = await createNode(owner.id, access, { content, embedding: EMBEDDING, processedAt: new Date() });
      await db
        .update(tables.nodes)
        .set({ insertedAt: new Date("2025-01-01T00:00:00Z"), timeCheckedAt: checkedAt ? new Date(checkedAt) : null })
        .where(eq(tables.nodes.id, id));
      return id;
    };
    const checkedPast = await make("Release on 2025-02-01", "2025-06-02T00:00:00Z");
    const checkedUndated = await make("Deadline in spring", "2025-06-01T00:00:00Z");
    const freshUndated = await make("Meeting tomorrow", null);
    const freshPast = await make("Review on 2025-02-01", null);
    const order = async (limit?: number) => (await getTimeBoundNodesByAccess(access, { limit })).map((node) => node.id);

    expect(await order()).toEqual([freshPast, freshUndated, checkedUndated, checkedPast]);
    await markTimeChecked(await order(2));
    expect(await order(2)).toEqual([checkedUndated, checkedPast]);
  });
});
