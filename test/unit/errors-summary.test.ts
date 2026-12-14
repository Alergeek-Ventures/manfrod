import { describe, expect, it } from "vitest";
import { safeErrorSummary } from "../../lib/memory/errors.ts";

const SECRET = "Konrad uses Claude Max, card 4111 1111 1111 1111";

const drizzleError = (cause?: Error) =>
  new Error(`Failed query: insert into "nodes" ("content") values ($1)\nparams: ${SECRET}`, cause ? { cause } : undefined);

describe("safeErrorSummary", () => {
  it("keeps the message of a plain error", () => {
    expect(safeErrorSummary(new Error("access: should have at least 1 item(s)"))).toBe("Error: access: should have at least 1 item(s)");
  });

  it("uses the cause and its code instead of a drizzle query error's text and params", () => {
    const cause = Object.assign(new Error("connection terminated unexpectedly"), { name: "PostgresError", code: "57P01" });
    const summary = safeErrorSummary(drizzleError(cause));
    expect(summary).toBe("PostgresError: connection terminated unexpectedly (code 57P01)");
    expect(summary).not.toContain(SECRET);
    expect(summary).not.toContain("params");
  });

  it("hides the SQL and params of a query error without a cause", () => {
    const summary = safeErrorSummary(drizzleError());
    expect(summary).toBe("Error: database query failed");
    expect(summary).not.toContain(SECRET);
  });

  it("takes only the first line and at most 300 characters", () => {
    expect(safeErrorSummary(new Error("first\nsecond"))).toBe("Error: first");
    expect(safeErrorSummary(new Error("x".repeat(1000))).length).toBe(300);
  });

  it("copes with non-error values", () => {
    expect(safeErrorSummary(SECRET)).not.toContain(SECRET);
  });
});
