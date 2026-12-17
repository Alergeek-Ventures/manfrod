import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
if (enabled) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

const { findOrCreateBySlackId } = await import("../../lib/accounts.ts");
const { deleteAbsences, listAbsences, overlappingAbsences, upsertAbsence } = await import("../../lib/absences.ts");
const { loadExplicit } = await import("../../lib/office/presence-sources.ts");
const { setPresence } = await import("../../lib/office/presence-store.ts");

const person = () => findOrCreateBySlackId(`U${randomUUID().slice(0, 10)}`, `D${randomUUID().slice(0, 10)}`);

const record = (userId: string, startDate: string, endDate: string, access: string[], details = "urlop") =>
  upsertAbsence({ userId, startDate, endDate, kind: "off", details, access });

describe.skipIf(!enabled)("absences store", () => {
  it("shows a client only absences shared with them", async () => {
    const user = await person();
    const { absence: team } = await record(user.id, "2031-06-02", "2031-06-03", ["internal"]);
    const { absence: acme } = await record(user.id, "2031-06-05", "2031-06-06", ["internal", "external/acme"]);
    const { absence: everyone } = await record(user.id, "2031-06-09", "2031-06-10", ["internal", "external/all"]);
    const visible = async (levels: string[], range = {}) =>
      (await listAbsences(levels, { userId: user.id, ...range })).map((row) => row.id);

    expect(await visible(["internal"])).toEqual([team.id, acme.id, everyone.id]);
    expect(await visible(["external/acme", "external/all"])).toEqual([acme.id, everyone.id]);
    expect(await visible(["external/other", "external/all"])).toEqual([everyone.id]);
    expect(await visible([])).toEqual([]);
    expect(await visible(["internal"], { from: "2031-06-03", to: "2031-06-05" })).toEqual([team.id, acme.id]);
  });

  it("merges every overlapping row into one and keeps all their access levels", async () => {
    const [user, other] = await Promise.all([person(), person()]);
    const first = await record(user.id, "2031-07-01", "2031-07-03", ["internal"]);
    await record(user.id, "2031-07-05", "2031-07-07", ["external/acme"]);
    const { absence: later } = await record(user.id, "2031-07-20", "2031-07-21", ["internal"]);
    const { absence: foreign } = await record(other.id, "2031-07-01", "2031-07-07", ["internal"]);

    const merged = await record(user.id, "2031-07-02", "2031-07-06", ["external/all"], "Grecja");
    expect(first.outcome).toBe("created");
    expect(merged.outcome).toBe("replaced");
    expect(merged.absence).toMatchObject({
      id: first.absence.id,
      startDate: "2031-07-02",
      endDate: "2031-07-06",
      details: "Grecja",
    });
    expect([...merged.absence.access].sort()).toEqual(["external/acme", "external/all", "internal"]);
    expect((await overlappingAbsences(user.id, "2031-07-01", "2031-07-31")).map((row) => row.id)).toEqual([first.absence.id, later.id]);
    expect((await overlappingAbsences(other.id, "2031-07-01", "2031-07-31")).map((row) => row.id)).toEqual([foreign.id]);
  });

  it("deletes the person's overlapping absences together with their leave statements", async () => {
    const [user, other] = await Promise.all([person(), person()]);
    const { absence } = await record(user.id, "2031-08-04", "2031-08-06", ["internal"]);
    const { absence: later } = await record(user.id, "2031-08-11", "2031-08-12", ["internal"]);
    await record(other.id, "2031-08-04", "2031-08-06", ["internal"]);
    await setPresence(user.id, "2031-08-04", "leave", "chat");
    await setPresence(user.id, "2031-08-05", "remote", "chat");
    await setPresence(other.id, "2031-08-04", "leave", "chat");

    const { deleted } = await deleteAbsences(user.id, "2031-08-06", "2031-08-07");
    expect(deleted.map((row) => row.id)).toEqual([absence.id]);
    expect((await overlappingAbsences(user.id, "2031-08-01", "2031-08-31")).map((row) => row.id)).toEqual([later.id]);
    expect(await overlappingAbsences(other.id, "2031-08-01", "2031-08-31")).toHaveLength(1);
    expect(await loadExplicit([user.id], "2031-08-04")).toEqual([]);
    expect(await loadExplicit([user.id], "2031-08-05")).toHaveLength(1);
    expect(await loadExplicit([other.id], "2031-08-04")).toHaveLength(1);
    expect((await deleteAbsences(user.id, "2031-08-06", "2031-08-07")).deleted).toEqual([]);
  });
});
