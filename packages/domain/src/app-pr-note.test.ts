import { describe, expect, it } from "vitest";
import { appPrBody, ensurePrFormat } from "./app-pr-note";
import { briefPrBody } from "./brief";
import { parseReleaseNote, prSectionProblems } from "./release-note";

const passes = (body: string) => [...parseReleaseNote(body).problems, ...prSectionProblems(body)];
const note = { whatChanged: "a.", howItWorks: "b.", risks: "None.", howVerified: "Tests." };

// AI-529, AI-666: every PR the App opens outside builds passes the managed repo's check.
describe("appPrBody", () => {
  it("GivenANote_WhenRendered_ThenTheBlockComesFirstThenTheSectionsInOrder", () => {
    const body = appPrBody(
      { ...note, whatChanged: "Something  new.", howItWorks: "It works\nlike this." },
      "Details.",
    );
    expect(body).toBe(
      [
        "What changed: Something new.",
        "How it works: It works like this.",
        "",
        "## Summary",
        "",
        "Details.",
        "",
        "## Risks",
        "",
        "None.",
        "",
        "## How verified",
        "",
        "Tests.",
      ].join("\n"),
    );
    expect(passes(body)).toEqual([]);
  });

  it("GivenNeedsYou_WhenRendered_ThenItIsTheThirdLine", () => {
    const body = appPrBody({ ...note, needsYou: "Merge it." }, "x");
    expect(parseReleaseNote(body).note?.needsYou).toBe("Merge it.");
  });

  it("GivenAFieldOverItsCapOrAnEmptySection_WhenRendered_ThenItThrows", () => {
    expect(() => appPrBody({ ...note, whatChanged: "word ".repeat(26) }, "x")).toThrow(
      /PR description/,
    );
    expect(() => appPrBody({ ...note, whatChanged: " " }, "x")).toThrow();
    expect(() => appPrBody({ ...note, risks: " " }, "x")).toThrow(/Risks/);
    expect(() => appPrBody(note, "")).toThrow(/Summary/);
  });
});

describe("ensurePrFormat", () => {
  it("GivenABodyThatPasses_WhenEnsured_ThenItIsUnchanged", () => {
    const body = appPrBody(note, "More.");
    expect(ensurePrFormat("Title", body)).toBe(body);
  });

  it("GivenABodyWithNothing_WhenEnsured_ThenAGenericNoteFirstAndEverySectionAdded", () => {
    const body = ensurePrFormat("MEDI: Project brief", "Rendered from answers.");
    expect(
      body.startsWith("What changed: The Andy Intelligence App proposes: MEDI: Project brief."),
    ).toBe(true);
    expect(body).toContain("Rendered from answers.");
    expect(body).toContain("## Summary\n\nMEDI: Project brief, proposed by");
    expect(passes(body)).toEqual([]);
  });

  it("GivenAnEmptySection_WhenEnsured_ThenAFilledOneCounts", () => {
    const body = ensurePrFormat(
      "T",
      "What changed: a.\nHow it works: b.\n\n## Summary\n\nx\n\n## Risks\n\n## How verified\n\ny",
    );
    expect(passes(body)).toEqual([]);
  });

  it("GivenALongTitleOrABrokenNote_WhenEnsured_ThenItStillPasses", () => {
    for (const [title, body] of [
      ["word ".repeat(80), ""],
      ["", "What changed: only half."],
      ["T", `What changed: ${"x ".repeat(30)}\nHow it works: y.`],
    ] as const) {
      expect(passes(ensurePrFormat(title, body))).toEqual([]);
    }
  });
});

describe("briefPrBody", () => {
  it("GivenEveryKind_WhenRendered_ThenItPasses", () => {
    for (const [kind, isNew] of [
      ["onboarding", true],
      ["onboarding", false],
      ["edit", false],
    ] as const) {
      expect(passes(briefPrBody(kind, isNew))).toEqual([]);
    }
  });
});
