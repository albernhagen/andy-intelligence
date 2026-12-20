import { describe, expect, it } from "vitest";
import {
  batchResultText,
  selectAll,
  selectRange,
  stillSelectable,
  toggleId,
} from "./idea-selection";

const board = ["a", "b", "c", "d", "e"];

describe("idea selection (AI-999)", () => {
  it("GivenAPick_WhenToggledTwice_ThenItJoinsAtTheEndThenLeaves", () => {
    expect(toggleId(["c"], "a")).toEqual(["c", "a"]);
    expect(toggleId(["c", "a"], "c")).toEqual(["a"]);
  });

  it("GivenAnAnchor_WhenShiftClickedBelowOrAbove_ThenTheRangeJoinsInGestureOrder", () => {
    expect(selectRange(["b"], board, "b", "d")).toEqual(["b", "c", "d"]);
    expect(selectRange(["d"], board, "d", "b")).toEqual(["d", "c", "b"]);
    // Already picked ones keep their place.
    expect(selectRange(["e", "c"], board, "c", "a")).toEqual(["e", "c", "b", "a"]);
  });

  it("GivenNoAnchorOnTheBoard_WhenShiftClicked_ThenOnlyThatCardJoins", () => {
    expect(selectRange([], board, null, "c")).toEqual(["c"]);
    expect(selectRange(["x"], board, "x", "c")).toEqual(["x", "c"]);
    expect(selectRange(["a"], board, "a", "zz")).toEqual(["a"]);
  });

  it("GivenACardMovedAway_WhenFiltered_ThenItDropsOutAndOrderStays", () => {
    expect(stillSelectable(["d", "a", "gone"], new Set(board))).toEqual(["d", "a"]);
  });

  it("GivenSomePicked_WhenAllSelected_ThenTheRestJoinInBoardOrder", () => {
    expect(selectAll(["d"], board)).toEqual(["d", "a", "b", "c", "e"]);
  });

  it("GivenMovesAndSkips_WhenSummarised_ThenTheToastSaysWhatMovedAndWhyEachSkipped", () => {
    expect(batchResultText(1, [])).toEqual({ title: "Moved 1 idea to Up next" });
    expect(
      batchResultText(2, [
        { key: "AI-3", ticketId: "t3", reason: "already_up_next" },
        { key: null, ticketId: "t9", reason: "not_found" },
      ]),
    ).toEqual({
      title: "Moved 2 ideas to Up next",
      description: "AI-3: already in Up next; A ticket: not found",
    });
    expect(batchResultText(0, [{ key: "AI-4", ticketId: "t4", reason: "changed" }]).title).toBe(
      "Nothing moved to Up next",
    );
  });
});
