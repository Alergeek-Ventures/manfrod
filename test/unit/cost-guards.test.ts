import { describe, expect, it } from "vitest";
import { MAX_STEPS_PER_TURN, routeStep, StepBudgetExceededError } from "../../lib/agent/model-router.ts";
import { maxRunsPerDay, validateCron } from "../../lib/memory/reminders.ts";

describe("agent step budget", () => {
  it("stops a turn after the step limit", async () => {
    const messages = [{ role: "user" as const, content: "loop forever" }];
    for (let step = 0; step < MAX_STEPS_PER_TURN; step += 1) await routeStep("budget-test", messages);
    await expect(routeStep("budget-test", messages)).rejects.toBeInstanceOf(StepBudgetExceededError);
  });

  it("starts a fresh budget for the next user message", async () => {
    const first = [{ role: "user" as const, content: "one" }];
    for (let step = 0; step < MAX_STEPS_PER_TURN; step += 1) await routeStep("budget-reset", first);
    await expect(routeStep("budget-reset", [...first, { role: "user" as const, content: "two" }])).resolves.toBeDefined();
  });
});

describe("recurring reminder interval", () => {
  it("rejects schedules that fire more often than once an hour", () => {
    expect(validateCron("* * * * *")).toMatch(/once an hour/);
    expect(validateCron("0,10 9 * * *")).toMatch(/once an hour/);
    expect(validateCron("*/30 * * * *")).toMatch(/once an hour/);
    expect(validateCron("0,30 8 * * *")).toMatch(/once an hour/);
    expect(validateCron("0 8 * * *")).toBeNull();
  });

  it("rejects schedules that run more than four times a day", () => {
    expect(validateCron("0 8-20 * * *")).toMatch(/up to 13 times a day/);
    expect(validateCron("0 8,12,16,20 * * *")).toBeNull();
    expect(validateCron("0 9,15 * * 1-5")).toBeNull();
  });

  it("counts the most runs a schedule has in one day", () => {
    expect(maxRunsPerDay("0 8-20 * * *")).toBe(13);
    expect(maxRunsPerDay("0 9,15 * * 1-5")).toBe(2);
    expect(maxRunsPerDay("0 8 * * *")).toBe(1);
    expect(maxRunsPerDay("not a cron")).toBe(0);
  });
});
