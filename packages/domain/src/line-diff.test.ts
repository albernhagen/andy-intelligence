import { describe, expect, it } from "vitest";
import { LINE_DIFF_MAX_CELLS, lineDiff } from "./line-diff";

describe("lineDiff (AI-1289)", () => {
  it("GivenOneChangedLine_WhenDiffed_ThenItIsRemovedThenAddedBetweenTheSameLines", () => {
    expect(lineDiff("a\nb\nc", "a\nB\nc")).toEqual([
      { kind: "same", text: "a" },
      { kind: "removed", text: "b" },
      { kind: "added", text: "B" },
      { kind: "same", text: "c" },
    ]);
  });

  it("GivenNoCurrentText_WhenDiffed_ThenEveryLineIsAdded", () => {
    expect(lineDiff(null, "a\nb\n")).toEqual([
      { kind: "added", text: "a" },
      { kind: "added", text: "b" },
    ]);
  });

  it("GivenTheSameTextButTrailingSpace_WhenDiffed_ThenEveryLineIsTheSame", () => {
    expect(lineDiff("a\nb", "a\nb\n\n").every((l) => l.kind === "same")).toBe(true);
  });

  it("GivenInsertedAndDeletedLines_WhenDiffed_ThenOnlyThoseLinesChange", () => {
    const out = lineDiff("a\nb\nc\nd", "a\nc\nd\ne");
    expect(out.filter((l) => l.kind !== "same")).toEqual([
      { kind: "removed", text: "b" },
      { kind: "added", text: "e" },
    ]);
  });

  it("GivenTextsPastTheTableCap_WhenDiffed_ThenAllOldLinesGoAndAllNewLinesCome", () => {
    const n = Math.ceil(Math.sqrt(LINE_DIFF_MAX_CELLS)) + 1;
    const old = Array.from({ length: n }, (_, i) => `l${i}`).join("\n");
    const out = lineDiff(old, old);
    expect(out).toHaveLength(2 * n);
    expect(out[0]).toEqual({ kind: "removed", text: "l0" });
    expect(out.at(-1)).toEqual({ kind: "added", text: `l${n - 1}` });
  });
});
