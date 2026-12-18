import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  limit: "1.00" as string | null,
  logJobEvent: vi.fn(async () => ({})),
  addUpdate: vi.fn(async () => {}),
}));

vi.mock("../../lib/db/index.ts", () => {
  const query = { from: () => query, where: () => query, limit: async () => [{ limit: mocks.limit }] };
  return {
    db: { select: () => query },
    tables: { recurringReminders: { id: "id", maxCostUsd: "max" }, agentTasks: { id: "id", maxCostUsd: "max" } },
  };
});
vi.mock("../../lib/tasks/job-records.ts", () => ({ logJobEvent: mocks.logJobEvent }));
vi.mock("../../lib/tasks/index.ts", () => ({ addUpdate: mocks.addUpdate }));

const { addCost, noteModel, recordCostStop, startCostTracking, stopCostTracking } = await import("../../lib/tasks/cost-limit.ts");

const recurring = { recurringReminderId: "job-1", taskId: null };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.limit = "1.00";
});

describe("cost limit per run", () => {
  it("stops a recurring run once it spends its limit, once, and records why", async () => {
    await startCostTracking("s1", recurring);
    expect(addCost("s1", { costUsd: 0.6 })).toBeNull();
    const stopped = addCost("s1", { costUsd: 0.5 });
    expect(stopped).toMatchObject({ limit: 1, spent: 1.1 });
    expect(addCost("s1", { costUsd: 5 })).toBeNull();
    await recordCostStop(stopped!);
    expect(mocks.logJobEvent).toHaveBeenCalledWith("job-1", expect.objectContaining({ kind: "cost_limit" }));
  });

  it("prices tokens by model when the provider gives no cost, and notes stops on tasks", async () => {
    await startCostTracking("s2", { recurringReminderId: null, taskId: "task-1" });
    noteModel("s2", "openrouter/anthropic/claude-opus-5.5");
    const stopped = addCost("s2", { input_tokens: 300_000, output_tokens: 0 });
    expect(stopped?.spent).toBeCloseTo(1.2);
    await recordCostStop(stopped!);
    expect(mocks.addUpdate).toHaveBeenCalledWith("task-1", expect.stringContaining("$1.00"));
  });

  it("does not track runs without a job, without a limit, or after the turn ends", async () => {
    await startCostTracking("s3", { recurringReminderId: null, taskId: null });
    expect(addCost("s3", { costUsd: 100 })).toBeNull();
    mocks.limit = null;
    await startCostTracking("s4", recurring);
    expect(addCost("s4", { costUsd: 100 })).toBeNull();
    mocks.limit = "1.00";
    await startCostTracking("s5", recurring);
    stopCostTracking("s5");
    expect(addCost("s5", { costUsd: 100 })).toBeNull();
  });
});
