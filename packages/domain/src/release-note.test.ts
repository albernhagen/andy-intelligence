import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  RELEASE_NOTE_MAX_CHARS,
  releaseNoteWords,
  firstSentence,
  labelOf,
  parseReleaseNote,
  PR_SECTIONS,
  prSectionProblems,
  renderPrSections,
  stripComments,
  withoutOtherFields,
} from "./release-note";

const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");

describe("parseReleaseNote", () => {
  it("GivenAFullBlock_WhenParsed_ThenAllThreeFieldsAndNoProblems", () => {
    const body = [
      "https://ai.andybernhagen.com/p/ai/t/AI-159",
      "",
      "What changed: Andy can read what merged on one page.",
      "How it works: The webhook stores the note on merge.",
      "Needs you: Mark the check as required.",
      "",
      "## Summary",
    ].join("\n");
    expect(parseReleaseNote(body)).toEqual({
      note: {
        whatChanged: "Andy can read what merged on one page.",
        howItWorks: "The webhook stores the note on merge.",
        needsYou: "Mark the check as required.",
      },
      problems: [],
    });
  });

  it("GivenBoldListLabelsAndAContinuationLine_WhenParsed_ThenTextIsJoined", () => {
    const body = [
      "- **What changed:** A page.",
      "- **How it works**: One route",
      "  and one tool.",
    ].join("\n");
    expect(parseReleaseNote(body).note).toEqual({
      whatChanged: "A page.",
      howItWorks: "One route and one tool.",
      needsYou: null,
    });
  });

  it("GivenNoBlock_WhenParsed_ThenNoNoteAndBothRequiredFieldsNamed", () => {
    const result = parseReleaseNote("## Summary\nSomething.");
    expect(result.note).toBeNull();
    expect(result.problems).toEqual([
      '"What changed:" is missing or empty.',
      '"How it works:" is missing or empty.',
    ]);
  });

  it("GivenAFieldOverItsCap_WhenParsed_ThenTheProblemSaysWhichAndByHowMuch", () => {
    const body = `What changed: ${words(31)}\nHow it works: ${words(45)}\nNeeds you: ${words(26)}`;
    const result = parseReleaseNote(body);
    expect(result.problems).toEqual([
      '"What changed:" is 31 words; the cap is 25 (6 over).',
      '"Needs you:" is 26 words; the cap is 25 (1 over).',
    ]);
    expect(result.note?.whatChanged).toBe(words(31));
  });

  it("GivenTheBlockOnlyInsideACodeFence_WhenParsed_ThenItDoesNotCount", () => {
    const body = "```\nWhat changed: x\nHow it works: y\n```";
    expect(parseReleaseNote(body).note).toBeNull();
  });

  it("GivenTheUnfilledPrTemplate_WhenParsed_ThenEveryFieldIsMissingOrEmpty", () => {
    const template = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../../../.github/pull_request_template.md"),
      "utf8",
    );
    expect(parseReleaseNote(template)).toEqual({
      note: null,
      problems: [
        '"What changed:" is missing or empty.',
        '"How it works:" is missing or empty.',
        '"Needs you:" is empty: remove it or fill it.',
      ],
    });
  });

  it("GivenTwoBlocks_WhenParsed_ThenTheFirstWins", () => {
    const body =
      "What changed: first\nHow it works: one\n\nWhat changed: second\nHow it works: two";
    expect(parseReleaseNote(body).note?.whatChanged).toBe("first");
  });

  it("GivenAnEmptyNeedsYou_WhenParsed_ThenAProblem", () => {
    const body = "What changed: a\nHow it works: b\nNeeds you:";
    expect(parseReleaseNote(body).problems).toEqual([
      '"Needs you:" is empty: remove it or fill it.',
    ]);
  });

  it("GivenAHugeField_WhenParsed_ThenStoredTextIsCappedInCharacters", () => {
    const body = `What changed: ${"x".repeat(5000)}\nHow it works: b`;
    expect(parseReleaseNote(body).note?.whatChanged).toHaveLength(RELEASE_NOTE_MAX_CHARS);
  });

  it("GivenAHeadingRightAfterAField_WhenParsed_ThenTheFieldStopsThere", () => {
    const body = "What changed: a\n## Summary\nmore\nHow it works: b";
    expect(parseReleaseNote(body).note?.whatChanged).toBe("a");
  });
});

describe("Catch-up and code names (AI-1006)", () => {
  it("GivenACatchUpLineRightAfterTheNote_WhenParsed_ThenHowItWorksStopsBeforeIt", () => {
    const body = "What changed: A page.\nHow it works: A route.\nCatch-up: none\n\n## Summary";
    expect(parseReleaseNote(body).note?.howItWorks).toBe("A route.");
    const bold = "What changed: A page.\n- **How it works:** A route.\n- **Catch-up:** none";
    expect(parseReleaseNote(bold).note?.howItWorks).toBe("A route.");
  });

  it("GivenCodeNames_WhenParsed_ThenEachProblemNamesTheWord", () => {
    const body = "What changed: Sets epicRunsAtOnce.\nHow it works: Stops on blocker_cycle.";
    expect(parseReleaseNote(body).problems).toEqual([
      '"What changed:" has the code name "epicRunsAtOnce"; say what it does in plain words.',
      '"How it works:" has the code name "blocker_cycle"; say what it does in plain words.',
    ]);
  });

  it("GivenPlainWordsWithCapitals_WhenParsed_ThenNoCodeNameProblem", () => {
    const body = "What changed: GitHub shows a PR-12 page.\nHow it works: Uses Cloud Run.";
    expect(parseReleaseNote(body).problems).toEqual([]);
  });

  it("GivenBrandWordsAndStyleNames_WhenParsed_ThenNoCodeNameProblem", () => {
    const body =
      "What changed: Andy sees the page on iOS, macOS and iPhone.\nHow it works: Words in camelCase or snake_case are rejected.";
    expect(parseReleaseNote(body).problems).toEqual([]);
  });

  it("GivenManagedProjectsLine_WhenParsed_ThenHowItWorksStopsBeforeIt", () => {
    const body = "What changed: A page.\nHow it works: A route.\nManaged projects: none";
    expect(parseReleaseNote(body).note?.howItWorks).toBe("A route.");
    const bold =
      "What changed: A page.\n- **How it works:** A route.\n- **Managed projects:** none";
    expect(parseReleaseNote(bold).note?.howItWorks).toBe("A route.");
  });

  it("GivenAStoredNoteEndingInCatchUp_WhenCleaned_ThenTheTailIsDropped", () => {
    expect(withoutOtherFields("A route. Catch-up: none")).toBe("A route.");
    expect(withoutOtherFields("A route.")).toBe("A route.");
    expect(withoutOtherFields("A route for the catch-up page.")).toBe(
      "A route for the catch-up page.",
    );
    expect(withoutOtherFields("A route. Managed projects: none")).toBe("A route.");
  });
});

describe("labelOf", () => {
  it("GivenLabelForms_WhenRead_ThenFieldAndText", () => {
    expect(labelOf("What changed: a")).toEqual(["whatChanged", "a"]);
    expect(labelOf("- **How it works**: b")).toEqual(["howItWorks", "b"]);
    expect(labelOf("**Needs you:** c")).toEqual(["needsYou", "c"]);
    expect(labelOf("* needs you : d")).toEqual(["needsYou", "d"]);
    expect(labelOf("What changed a")).toBeNull();
    expect(labelOf("Nothing: here")).toBeNull();
  });

  it("GivenManySpacesAfterALabel_WhenRead_ThenFast", () => {
    const start = performance.now();
    expect(labelOf(`needs you${" ".repeat(100_000)}x`)).toBeNull();
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe("stripComments", () => {
  it("GivenClosedAndUnclosedComments_WhenStripped_ThenNoCommentTextSurvives", () => {
    expect(stripComments("a<!-- x -->b<!-- y -->c")).toBe("abc");
    expect(stripComments("keep <!-- never closed\nWhat changed: hidden")).toBe("keep ");
    expect(stripComments("<!--".repeat(50_000))).toBe("");
  });
});

describe("firstSentence", () => {
  it("GivenALinkHeadingAndProse_WhenRead_ThenTheFirstProseSentence", () => {
    const body =
      "https://ai.andybernhagen.com/p/ai/t/AI-1\n\n## Summary\n\nAdds **a page**. Then more.";
    expect(firstSentence(body)).toBe("Adds a page.");
  });

  it("GivenALongSentence_WhenRead_ThenCutToTheCapWithAnEllipsis", () => {
    expect(firstSentence(words(30), 25)).toBe(`${words(25)}…`);
  });

  it("GivenNoProse_WhenRead_ThenEmpty", () => {
    expect(firstSentence("## Summary\n<!-- x -->\n```\ncode\n```")).toBe("");
  });

  it("GivenAListItem_WhenRead_ThenTheMarkerIsDropped", () => {
    expect(firstSentence("## Summary\n- Ships the store. Also tests.")).toBe("Ships the store.");
  });
});

describe("releaseNoteWords", () => {
  it("GivenExtraWhitespace_WhenCounted_ThenOnlyWords", () => {
    expect(releaseNoteWords("  a  b\n c ")).toBe(3);
  });
});

// AI-666: one section list for build, App and session PRs.
describe("prSectionProblems", () => {
  const filled = renderPrSections({ Summary: "x", Risks: "None.", "How verified": "Tests." });
  const root = join(dirname(fileURLToPath(import.meta.url)), "../../..");

  it("GivenEverySectionWithText_WhenChecked_ThenNoProblems", () => {
    expect(prSectionProblems(filled)).toEqual([]);
  });

  it("GivenNothing_WhenChecked_ThenNamesEveryMissingSection", () => {
    expect(prSectionProblems("")).toEqual(
      PR_SECTIONS.map((s) => expect.stringContaining(`"## ${s.heading}" is missing`)),
    );
  });

  it("GivenOnlyCommentsOrASameLevelHeading_WhenChecked_ThenTheSectionIsEmpty", () => {
    const body = "## Summary\n\n<!-- hint -->\n\n## Risks\n## Other\ntext\n## How verified\nok";
    expect(prSectionProblems(body)).toEqual([
      expect.stringContaining('"## Summary" is empty'),
      expect.stringContaining('"## Risks" is empty'),
    ]);
  });

  it("GivenSubheadingsBoldColonsOrCode_WhenChecked_ThenTheyCountAsText", () => {
    const body =
      "# **Summary:**\n### Written\n## Risks ##\n```\n## not a heading\n```\n## How verified\n- a";
    expect(prSectionProblems(body)).toEqual([]);
  });

  it("GivenAHeadingInACodeFence_WhenChecked_ThenItIsNotASection", () => {
    expect(prSectionProblems("```\n## Summary\nx\n```")).toContainEqual(
      expect.stringContaining('"## Summary" is missing'),
    );
  });

  it("GivenAnEmptySectionFilledLater_WhenChecked_ThenTheLaterOneCounts", () => {
    expect(prSectionProblems(`## Risks\n\n${filled}`)).toEqual([]);
  });

  it("GivenTheRepoAndManagedTemplates_WhenChecked_ThenEachListsEverySection", () => {
    for (const path of [
      ".github/pull_request_template.md",
      "template/.github/pull_request_template.md",
    ]) {
      const problems = prSectionProblems(readFileSync(join(root, path), "utf8"));
      expect(problems.filter((p) => p.includes("missing"))).toEqual([]);
    }
  });
});
