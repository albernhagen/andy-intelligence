// AI-1115 (ADR-0612): builds may edit the review scripts, so the secrets check is their only
// guard: every review script must be on its list (platform/actions/review-owner-check/paths.json).
import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { guarded } from "../platform/actions/review-owner-check/scope.mjs";

describe("secrets check paths", () => {
  it("GivenEveryReviewScript_WhenChecked_ThenTheListGuardsEachOne", () => {
    const scripts = readdirSync(import.meta.dirname)
      .filter((f) => f.startsWith("review-"))
      .map((f) => `scripts/${f}`);
    expect(scripts.length).toBeGreaterThan(0);
    expect(guarded(scripts)).toEqual(scripts);
  });
});
