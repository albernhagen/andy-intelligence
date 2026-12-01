import { describe, expect, it } from "vitest";
import {
  BRIEF_PAGES,
  EMPTY_DRAFT,
  composeFeedback,
  draftFrom,
  fieldProblem,
  loadOpenedBrief,
  missingOn,
  sectionWordsOf,
  toAnswers,
  type BriefDraft,
} from "./brief-draft";

const full = {
  ...EMPTY_DRAFT,
  idea: "Runs.",
  problem: "Hidden.",
  users: "Andy.",
  business: "None.",
  vision: "Totals.",
  goals: "One\n\n Two ",
  stack: "TS.",
  cloud: "GCP.",
  environments: "Dev.",
  constraints: "Cheap.",
  qualityBar: "Tests.",
};

describe("brief draft", () => {
  it("GivenEveryRequiredAnswer_WhenConverted_ThenListsAreOneItemPerLine", () => {
    expect(toAnswers("Trail log", full)).toMatchObject({
      projectName: "Trail log",
      goals: ["One", "Two"],
      nonGoals: [],
      openQuestions: [],
    });
  });

  it("GivenNoDesignAnswer_WhenConverted_ThenDesignIsLeftOut", () => {
    expect(toAnswers("Trail log", full)).not.toHaveProperty("design");
  });

  it("GivenAMissingRequiredAnswer_WhenConverted_ThenNull", () => {
    expect(toAnswers("Trail log", { ...full, vision: " " })).toBeNull();
  });

  it("GivenTheFirstPageEmpty_WhenChecked_ThenItsFourQuestionsAreMissing", () => {
    expect(missingOn(BRIEF_PAGES[0]!, EMPTY_DRAFT).map((q) => q.field)).toEqual([
      "idea",
      "problem",
      "users",
      "business",
    ]);
  });

  it("GivenEveryPage_WhenListed_ThenTheyAskEverySchemaAnswerOnce", () => {
    const fields = BRIEF_PAGES.flatMap((p) => p.questions.map((q) => q.field)).sort();
    expect(fields).toEqual(Object.keys(EMPTY_DRAFT).sort());
  });

  it("GivenDiscoveryAnswers_WhenADraftStarts_ThenTheyFillItsFields", () => {
    expect(draftFrom({ idea: "Runs." })).toEqual({ ...EMPTY_DRAFT, idea: "Runs." });
  });
});

describe("opened brief link", () => {
  it("GivenAStoredLinkThatIsNotGitHubHttps_WhenLoaded_ThenIgnored", () => {
    localStorage.setItem("brief-pr:x", JSON.stringify({ number: 1, url: "javascript:alert(1)" }));
    expect(loadOpenedBrief("x")).toBeNull();
  });

  it("GivenAGitHubLink_WhenLoaded_ThenKept", () => {
    const url = "https://github.com/o/r/pull/1";
    localStorage.setItem("brief-pr:y", JSON.stringify({ number: 1, url }));
    expect(loadOpenedBrief("y")).toEqual({ number: 1, url });
  });
});

describe("composeFeedback (AI-412)", () => {
  it("GivenAnswersAndFeedback_WhenComposed_ThenAnsweredQuestionsComeFirstThenTheFeedback", () => {
    expect(
      composeFeedback(
        " Shorter goals ",
        ["Which cloud?", "Who pays?"],
        { "Which cloud?": " GCP " },
        4000,
      ),
    ).toBe("Answers to your questions:\n\nQ: Which cloud?\nA: GCP\n\nShorter goals");
  });

  it("GivenNothing_WhenComposed_ThenEmpty", () => {
    expect(composeFeedback("  ", ["Which cloud?"], { "Which cloud?": " " }, 4000)).toBe("");
  });

  it("GivenTooMuch_WhenComposed_ThenCutToTheCap", () => {
    expect(composeFeedback("x".repeat(50), [], {}, 10)).toHaveLength(10);
  });
});

describe("fieldProblem (AI-419)", () => {
  const empty: BriefDraft = EMPTY_DRAFT;
  const question = (field: string) =>
    BRIEF_PAGES.flatMap((p) => p.questions).find((q) => q.field === field)!;

  it("GivenAVisionOverItsCap_WhenChecked_ThenItSaysByHowMuch", () => {
    const draft = { ...empty, vision: "word ".repeat(205) };
    expect(sectionWordsOf(draft).vision).toEqual({ title: "Vision", words: 205, maxWords: 200 });
    expect(fieldProblem(question("vision"), draft)).toMatch(/^Vision is 205 words; cut 5/);
    expect(fieldProblem(question("vision"), { ...empty, vision: "word ".repeat(150) })).toBeNull();
  });

  it("GivenGoalsAndNonGoals_WhenTheirSectionIsOver_ThenBothFieldsSayIt", () => {
    const draft = {
      ...empty,
      goals: "a b c d e f g h i j k l m n o p q r s t\n".repeat(15),
      nonGoals: "x y z w\n".repeat(15),
    };
    expect(fieldProblem(question("goals"), draft)).toMatch(/^Goals and non-goals is \d+ words/);
    expect(fieldProblem(question("nonGoals"), draft)).toMatch(/^Goals and non-goals is/);
  });

  it("GivenTooManyOrTooLongListItems_WhenChecked_ThenTheLimitIsNamed", () => {
    expect(fieldProblem(question("goals"), { ...empty, goals: "g\n".repeat(16) })).toBe(
      "16 items; at most 15, one per line.",
    );
    expect(fieldProblem(question("goals"), { ...empty, goals: `ok\n${"x".repeat(501)}` })).toBe(
      "Line 2 is 501 characters; at most 500.",
    );
  });
});
