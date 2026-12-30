import { describe, expect, it } from "vitest";
import { acceptedNote } from "./ticket-questions";

// AI-1379: the old note read "The held question is accepted, but … misses: 1 held question".
describe("acceptedNote", () => {
  it("GivenAnotherHeldQuestionWaits_WhenNoted_ThenItSaysOneMoreWaits", () => {
    expect(acceptedNote(["1 held question asked or accepted"])).toBe(
      "That held question is accepted; 1 more held question waits to be accepted or asked.",
    );
  });

  it("GivenHeldQuestionsAndAFieldMissing_WhenNoted_ThenBothAreNamed", () => {
    expect(acceptedNote(["2 held questions asked or accepted", "size justification"])).toBe(
      "That held question is accepted; 2 more held questions wait to be accepted or asked, and the Ready checklist still misses: size justification.",
    );
  });

  it("GivenOnlyAFieldMissing_WhenNoted_ThenTheChecklistGap", () => {
    expect(acceptedNote(["size justification"])).toBe(
      "That held question is accepted; the Ready checklist still misses: size justification.",
    );
  });
});
