import { describe, expect, it } from "vitest";
import { ensureReleaseNote, withReleaseNote } from "./app-pr-note";
import { briefPrBody } from "./brief";
import { parseReleaseNote } from "./release-note";

// AI-529: every PR the App opens outside builds passes the managed repo's release-note check.
describe("withReleaseNote", () => {
  it("GivenANote_WhenAdded_ThenTheBlockComesFirstAndPassesTheCheck", () => {
    const body = withReleaseNote(
      { whatChanged: "Something  new.", howItWorks: "It works\nlike this." },
      "## Details",
    );
    expect(body).toBe(
      "What changed: Something new.\nHow it works: It works like this.\n\n## Details",
    );
    expect(parseReleaseNote(body).problems).toEqual([]);
  });

  it("GivenNeedsYou_WhenAdded_ThenItIsTheThirdLine", () => {
    const body = withReleaseNote(
      { whatChanged: "a.", howItWorks: "b.", needsYou: "Merge it." },
      "x",
    );
    expect(parseReleaseNote(body).note?.needsYou).toBe("Merge it.");
  });

  it("GivenAFieldOverItsCapOrEmpty_WhenAdded_ThenItThrows", () => {
    expect(() =>
      withReleaseNote({ whatChanged: "word ".repeat(26), howItWorks: "b." }, "x"),
    ).toThrow(/release note/);
    expect(() => withReleaseNote({ whatChanged: " ", howItWorks: "b." }, "x")).toThrow();
  });
});

describe("ensureReleaseNote", () => {
  it("GivenABodyWithAValidNote_WhenEnsured_ThenItIsUnchanged", () => {
    const body = "What changed: A.\nHow it works: B.\n\nMore.";
    expect(ensureReleaseNote("Title", body)).toBe(body);
  });

  it("GivenABodyWithoutANote_WhenEnsured_ThenAGenericNoteFromTheTitleComesFirst", () => {
    const body = ensureReleaseNote("MEDI: Project brief", "Rendered from answers.");
    expect(
      body.startsWith("What changed: The Andy Intelligence App proposes: MEDI: Project brief."),
    ).toBe(true);
    expect(body.endsWith("Rendered from answers.")).toBe(true);
    expect(parseReleaseNote(body).problems).toEqual([]);
  });

  it("GivenALongTitleOrABrokenNote_WhenEnsured_ThenTheNoteStillPasses", () => {
    for (const [title, body] of [
      ["word ".repeat(80), ""],
      ["", "What changed: only half."],
      ["T", `What changed: ${"x ".repeat(30)}\nHow it works: y.`],
    ] as const) {
      expect(parseReleaseNote(ensureReleaseNote(title, body)).problems).toEqual([]);
    }
  });
});

describe("briefPrBody", () => {
  it("GivenEveryKind_WhenRendered_ThenTheNotePasses", () => {
    for (const [kind, isNew] of [
      ["onboarding", true],
      ["onboarding", false],
      ["edit", false],
    ] as const) {
      expect(parseReleaseNote(briefPrBody(kind, isNew)).problems).toEqual([]);
    }
  });
});
