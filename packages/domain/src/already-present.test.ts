import { describe, expect, it } from "vitest";
import {
  ALREADY_PRESENT_LINE,
  ALREADY_PRESENT_PREFIX,
  ALREADY_PRESENT_REASON_MAX,
  alreadyPresentReason,
} from "./already-present";

describe("alreadyPresentReason (AI-1056)", () => {
  it.each([
    ["Already present: ci.yml runs it.", "ci.yml runs it."],
    ["already PRESENT:\n\nci.yml\nruns it.", "ci.yml runs it."],
    ["**Already present:** ci.yml runs it.", "ci.yml runs it."],
    ["## Already present: ci.yml runs it.", "ci.yml runs it."],
  ])("GivenASummaryStartingWithTheMarker_%s_WhenRead_ThenItsReason", (summary, want) => {
    expect(alreadyPresentReason(summary)).toBe(want);
  });

  it.each([
    [null],
    [""],
    ["Added the workflow."],
    ["The change is not already present: ci.yml lacks it."],
    ["Already present:   "],
  ])("GivenNoMarkerOrNoReason_%s_WhenRead_ThenNull", (summary) => {
    expect(alreadyPresentReason(summary)).toBeNull();
  });

  it("GivenALongReason_WhenRead_ThenItIsCapped", () => {
    const reason = alreadyPresentReason(`Already present: ${"x".repeat(1000)}`);
    expect(reason).toHaveLength(ALREADY_PRESENT_REASON_MAX);
    expect(reason?.endsWith("…")).toBe(true);
  });

  it("GivenThePromptLine_WhenRead_ThenItNamesTheMarker", () => {
    expect(ALREADY_PRESENT_LINE).toContain(`"${ALREADY_PRESENT_PREFIX}"`);
  });
});
