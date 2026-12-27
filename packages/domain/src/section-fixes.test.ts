import { describe, expect, it } from "vitest";
import {
  diffCounts,
  dropOnRead,
  fixReason,
  isApplied,
  isSectionStale,
  lineDiff,
} from "./section-fixes";

/** AI-1289: reviewing pending section changes. */
describe("lineDiff", () => {
  it("GivenOneChangedLine_WhenDiffed_ThenItIsRemovedAndAddedAndTheRestKept", () => {
    expect(lineDiff("a\nb\nc", "a\nB\nc")).toEqual([
      { kind: "same", text: "a" },
      { kind: "del", text: "b" },
      { kind: "add", text: "B" },
      { kind: "same", text: "c" },
    ]);
  });

  it("GivenAnEmptySection_WhenDiffed_ThenEveryLineIsAdded", () => {
    const lines = lineDiff(null, "x\ny");
    expect(diffCounts(lines)).toEqual({ added: 2, removed: 0 });
  });

  it("GivenOnlyOuterBlankLinesDiffer_WhenDiffed_ThenNothingChanges", () => {
    expect(lineDiff("\na\r\nb\n\n", "a\nb").every((l) => l.kind === "same")).toBe(true);
  });

  it("GivenTextPastTheLineLimit_WhenDiffed_ThenOldOutNewIn", () => {
    const big = Array.from({ length: 2_001 }, (_, i) => `l${i}`).join("\n");
    expect(diffCounts(lineDiff(big, "x"))).toEqual({ added: 1, removed: 2_001 });
  });
});

describe("staleness", () => {
  it("GivenABaseThatMatchesMain_WhenChecked_ThenNotStale", () => {
    expect(isSectionStale({ base: "Hikers." }, "Hikers.\n")).toBe(false);
    expect(isSectionStale({ base: null }, null)).toBe(false);
  });

  it("GivenMainMovedOn_WhenChecked_ThenStale", () => {
    expect(isSectionStale({ base: "Hikers." }, "Climbers.")).toBe(true);
    expect(isSectionStale({ base: null }, "Now written.")).toBe(true);
  });

  it("GivenNoBaseOrACutRead_WhenChecked_ThenNeverStale", () => {
    expect(isSectionStale({}, "anything")).toBe(false);
    expect(isSectionStale({ base: "a" }, "b", true)).toBe(false);
  });

  it("GivenAReviewFix_WhenStaleOrApplied_ThenDropped_AndAnOwnersNever", () => {
    const fix = { source: "review" as const, base: "a", markdown: "b" };
    expect(dropOnRead(fix, "c", false)).toBe(true);
    expect(dropOnRead(fix, "b", false)).toBe(true);
    expect(dropOnRead(fix, "a", false)).toBe(false);
    expect(dropOnRead(fix, "c", true)).toBe(false);
    expect(dropOnRead({ ...fix, source: "owner" }, "c", false)).toBe(false);
    expect(isApplied({ markdown: "b\n" }, "b")).toBe(true);
  });
});

describe("fixReason", () => {
  it("GivenALongMultiLineTitle_WhenKept_ThenOneLineCutAtTheCap", () => {
    expect(fixReason(" a\n  b ")).toBe("a b");
    expect(fixReason("x".repeat(400))).toHaveLength(300);
    expect(fixReason("  ")).toBeNull();
    expect(fixReason(undefined)).toBeNull();
  });
});
