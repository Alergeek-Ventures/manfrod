import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";

const enabled = Boolean(process.env.TEST_DATABASE_URL);
if (enabled) process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;

const { findOrCreateBySlackId } = await import("../../lib/accounts.ts");
const { addAbsencesAccess, addLeave, deleteAbsences, listAbsences, overlappingAbsences, upsertAbsence } =
  await import("../../lib/absences.ts");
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

  it("merges overlapping rows on a correction without widening access", async () => {
    const [user, other] = await Promise.all([person(), person()]);
    const first = await record(user.id, "2031-07-01", "2031-07-03", ["internal", "external/all", "external/acme"]);
    await record(user.id, "2031-07-05", "2031-07-07", ["internal", "external/acme"]);
    const { absence: later } = await record(user.id, "2031-07-20", "2031-07-21", ["internal"]);
    const { absence: foreign } = await record(other.id, "2031-07-01", "2031-07-07", ["internal"]);

    const merged = await record(user.id, "2031-07-02", "2031-07-06", ["external/all"], "Grecja");
    expect(merged.outcome).toBe("replaced");
    expect(merged.absence).toMatchObject({
      id: first.absence.id,
      startDate: "2031-07-02",
      endDate: "2031-07-06",
      details: "Grecja",
      access: ["internal", "external/acme"],
    });
    expect((await overlappingAbsences(user.id, "2031-07-01", "2031-07-31")).map((row) => row.id)).toEqual([first.absence.id, later.id]);
    expect((await overlappingAbsences(other.id, "2031-07-01", "2031-07-31")).map((row) => row.id)).toEqual([foreign.id]);
  });

  it("falls back to the narrowest level when corrected rows share none", async () => {
    const user = await person();
    await record(user.id, "2031-07-01", "2031-07-02", ["internal"]);
    await record(user.id, "2031-07-03", "2031-07-04", ["external/acme"]);
    expect((await record(user.id, "2031-07-01", "2031-07-04", ["external/all"])).absence.access).toEqual(["internal"]);
    await record(user.id, "2031-07-06", "2031-07-07", [`private/${user.id}`]);
    expect((await record(user.id, "2031-07-01", "2031-07-07", ["internal"])).absence.access).toEqual([`private/${user.id}`]);
  });

  it("sets access explicitly when the admin panel replaces an absence", async () => {
    const user = await person();
    await record(user.id, "2031-07-01", "2031-07-04", ["internal"]);
    const access = ["internal", "external/all"];
    const { absence, outcome } = await upsertAbsence({
      userId: user.id,
      startDate: "2031-07-02",
      endDate: "2031-07-04",
      kind: "off",
      details: "vacation",
      access,
      replaceAccess: true,
      source: "admin",
    });
    expect(outcome).toBe("replaced");
    expect(absence.access).toEqual(access);
    expect(await listAbsences(["external/all"], { userId: user.id })).toHaveLength(1);
  });

  it("shares several absences at once without repeating a level and counts only existing ones", async () => {
    const user = await person();
    const { absence: first } = await record(user.id, "2031-07-01", "2031-07-01", ["internal"]);
    const { absence: second } = await record(user.id, "2031-07-08", "2031-07-08", ["internal", "external/all"]);
    expect(await addAbsencesAccess([first.id, second.id, randomUUID()], "external/all")).toBe(2);
    expect((await listAbsences(["external/all"], { userId: user.id })).map((row) => row.access)).toEqual([
      ["internal", "external/all"],
      ["internal", "external/all"],
    ]);
    expect(await addAbsencesAccess([randomUUID()], "external/all")).toBe(0);
  });

  it("adds only uncovered leave days, so shared holidays stay as they were and cancelling an added day keeps them", async () => {
    const user = await person();
    const { absence: holiday } = await record(user.id, "2031-12-22", "2031-12-25", ["internal", "external/all"], "urlop świąteczny");
    expect(await addLeave({ userId: user.id, dates: ["2031-12-23"], details: "lekarz", source: "office_presence" })).toEqual([]);

    const added = await addLeave({
      userId: user.id,
      dates: ["2031-12-29", "2031-12-25", "2031-12-26"],
      details: "wizyta u lekarza",
      source: "office_presence",
    });
    expect(added.map((row) => [row.startDate, row.endDate, row.access])).toEqual([
      ["2031-12-26", "2031-12-26", ["internal"]],
      ["2031-12-29", "2031-12-29", ["internal"]],
    ]);
    expect((await listAbsences(["external/all"], { userId: user.id })).map((row) => row.details)).toEqual(["urlop świąteczny"]);

    await deleteAbsences(user.id, "2031-12-26", "2031-12-26");
    const left = await overlappingAbsences(user.id, "2031-12-01", "2031-12-31");
    expect(left.map((row) => row.id)).toEqual([holiday.id, added[1].id]);
    expect(left[0]).toEqual(holiday);
  });

  it("splits, trims or removes work away around leave days, keeping its own details and access", async () => {
    const user = await person();
    const away = (startDate: string, endDate: string) =>
      upsertAbsence({
        userId: user.id,
        startDate,
        endDate,
        kind: "working_away",
        details: "Sztokholm",
        access: ["internal", "external/acme"],
      });
    await away("2031-09-01", "2031-10-31");
    await away("2031-11-03", "2031-11-03");
    await addLeave({
      userId: user.id,
      dates: ["2031-09-01", "2031-09-10", "2031-11-03"],
      details: "L4",
      source: "office_presence",
    });

    const rows = await overlappingAbsences(user.id, "2031-09-01", "2031-11-30");
    expect(rows.map((row) => [row.startDate, row.endDate, row.kind, row.details])).toEqual([
      ["2031-09-01", "2031-09-01", "off", "L4"],
      ["2031-09-02", "2031-09-09", "working_away", "Sztokholm"],
      ["2031-09-10", "2031-09-10", "off", "L4"],
      ["2031-09-11", "2031-10-31", "working_away", "Sztokholm"],
      ["2031-11-03", "2031-11-03", "off", "L4"],
    ]);
    const client = await listAbsences(["external/acme"], { userId: user.id });
    expect(client.map((row) => row.details)).toEqual(["Sztokholm", "Sztokholm"]);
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
