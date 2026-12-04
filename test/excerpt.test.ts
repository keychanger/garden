import { describe, it, expect } from "vitest";
import { alertExcerpt } from "../src/dashboard/excerpt.js";

describe("alertExcerpt", () => {
  it("returns short text whole, trimmed", () => {
    expect(alertExcerpt("  FAILED: missing data  ")).toBe("FAILED: missing data");
  });

  it("keeps the end of a long report, where the reason is", () => {
    const report = "Rebase skipped: origin/main is already an ancestor.\n\n"
      + "Validation: ".padEnd(600, "x ")
      + "\n\nRemaining blocker: lab sessions run without isolation.";
    const excerpt = alertExcerpt(report);
    expect(excerpt.length).toBeLessThanOrEqual(401);
    expect(excerpt.startsWith("…")).toBe(true);
    expect(excerpt).toContain("Remaining blocker: lab sessions run without isolation.");
    expect(excerpt).not.toContain("Rebase skipped");
  });

  it("starts the excerpt at a word boundary when one is near the cut", () => {
    const excerpt = alertExcerpt("word ".repeat(200), 50);
    expect(excerpt).toMatch(/^…word/);
  });
});
