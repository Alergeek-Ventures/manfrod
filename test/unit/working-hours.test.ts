import { describe, expect, it } from "vitest";
import { withinWorkingHours } from "../../lib/time.ts";

describe("withinWorkingHours", () => {
  it("keeps a time inside working hours", () => {
    const at = new Date("2026-12-15T10:30:00Z");
    expect(withinWorkingHours(at)).toEqual(at);
  });

  it("moves a night time before 8:00 to 8:00 the same day in Warsaw", () => {
    expect(withinWorkingHours(new Date("2026-12-15T00:00:00Z")).toISOString()).toBe("2026-12-15T07:00:00.000Z");
  });

  it("moves an evening time from 20:00 on to 8:00 the next day", () => {
    expect(withinWorkingHours(new Date("2026-12-15T20:30:00Z")).toISOString()).toBe("2026-12-16T07:00:00.000Z");
    expect(withinWorkingHours(new Date("2026-07-15T18:00:00Z")).toISOString()).toBe("2026-07-16T06:00:00.000Z");
  });
});
