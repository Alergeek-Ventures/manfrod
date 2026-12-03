import { describe, expect, it } from "vitest";
import { newestPrior } from "../../lib/memory/messages.ts";

describe("newestPrior", () => {
  it("picks the most recent of the thread reply and the DM sent on someone's behalf", () => {
    const reply = { content: "Codex i Claude, czy tylko jedno?", at: new Date("2026-12-03T10:22:41Z") };
    const dm = { content: "hej, piszę w imieniu Franka", at: new Date("2026-12-03T10:04:48Z") };
    expect(newestPrior(reply, dm)).toBe(reply);
    expect(newestPrior(null, dm)).toBe(dm);
    expect(newestPrior(null, null)).toBeNull();
  });
});
