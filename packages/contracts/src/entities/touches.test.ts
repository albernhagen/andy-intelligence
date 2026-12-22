import { describe, expect, it } from "vitest";
import { TouchesInput, TouchesOutput, cleanTouches, stripTouchNote } from "./touches";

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
});
