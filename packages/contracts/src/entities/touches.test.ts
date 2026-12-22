import { describe, expect, it } from "vitest";
import {
  TOUCH_LIMITS,
  TouchesInput,
  TouchesOutput,
  cleanTouches,
  isTouchPath,
  isTouchProse,
  stripTouchNote,
} from "./touches";

describe("touches (AI-1131)", () => {
  it("GivenATrailingNote_WhenStripped_ThenOnlyThePathRemains", () => {
    expect(stripTouchNote("apps/api/src/** (weekly review hooks, undo)")).toBe("apps/api/src/**");
    expect(stripTouchNote("a/b.ts")).toBe("a/b.ts");
  });

  it("GivenANoteOnAnInput_WhenParsed_ThenItIsStripped", () => {
    expect(TouchesInput.parse(["a/** (notes)", "b.ts"])).toEqual(["a/**", "b.ts"]);
  });

  it("GivenProseOnAnInput_WhenParsed_ThenItIsRefusedWithTheEntryNamed", () => {
    const r = TouchesInput.safeParse(["a/**", "the weekly review"]);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain("the weekly review");
  });

  it("GivenProseOnModelOutput_WhenParsed_ThenItIsDroppedAndThePathsKept", () => {
    expect(TouchesOutput.parse(["a/** (x)", "some prose", "a/**"])).toEqual(["a/**"]);
    expect(cleanTouches(["docs"])).toEqual(["docs"]);
  });

  it.each([
    ["a parent segment", "docs/security/.."],
    ["a hidden parent segment", "a/../b"],
    ["a current-directory segment", "apps/./api"],
    ["more stars than the limit", "*a".repeat(TOUCH_LIMITS.stars + 1)],
    [
      "too many segments",
      Array(TOUCH_LIMITS.segments + 1)
        .fill("d")
        .join("/"),
    ],
  ])("GivenAPathShapedEntryWith_%s_WhenChecked_ThenItIsNotAPathButNotProse", (_, entry) => {
    expect(isTouchPath(entry)).toBe(false);
    expect(isTouchProse(entry)).toBe(false);
    expect(TouchesInput.safeParse([entry]).success).toBe(false);
    expect(TouchesOutput.parse([entry, "a/**"])).toEqual(["a/**"]);
  });

  it("GivenALeadingSlashOrDot_WhenChecked_ThenItIsAPath", () => {
    expect(isTouchPath("./apps/web/")).toBe(true);
    expect(isTouchPath("/apps/web/x.ts")).toBe(true);
  });

  it("GivenProseWithOrWithoutANote_WhenChecked_ThenOnlyTheBareProseIsProse", () => {
    expect(isTouchProse("the weekly review")).toBe(true);
    expect(isTouchProse("apps/api/** (weekly review)")).toBe(false);
  });
});
