import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MAX_PR_TITLE, TITLE_KEY, hasTitleKey, keyedTitle } from "./pr-title";

describe("PR title keys (AI-1310)", () => {
  it("GivenTheReleaseNoteCheck_WhenRead_ThenItsTitlePatternIsThisOne", () => {
    const script = readFileSync(
      new URL("../../../scripts/release-note-check.mjs", import.meta.url),
      "utf8",
    );
    expect(script).toContain(`export const TITLE_PATTERN = ${TITLE_KEY.toString()};`);
  });

  it.each([
    ["AI-1: Fix it", true],
    ["  MEDI-42: Add a thing", true],
    ["Platform files update", false],
    ["AI-1:", false],
    ["ai-1: lower", false],
  ])("GivenTitle%s_WhenChecked_ThenHasKeyIs%s", (title, want) => {
    expect(hasTitleKey(title)).toBe(want);
  });

  it("GivenATitle_WhenKeyed_ThenTheKeyGoesFirst", () => {
    expect(keyedTitle("AI-9", "Platform files update")).toBe("AI-9: Platform files update");
  });

  it("GivenATitleWithAnotherKey_WhenKeyed_ThenItIsReplaced", () => {
    expect(keyedTitle("AI-9", "MEDI-3: Platform files")).toBe("AI-9: Platform files");
  });

  it("GivenAnEmptyOrLongTitle_WhenKeyed_ThenItHasTextAndFitsGitHub", () => {
    expect(keyedTitle("AI-9", "  ")).toBe("AI-9: Update");
    expect(keyedTitle("AI-9", "x".repeat(400))).toHaveLength(MAX_PR_TITLE);
  });
});
