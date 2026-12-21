import { describe, expect, it } from "vitest";
import { END, START, buildArtifact, buildLink, replaceSection } from "./screenshot-table.mjs";

describe("buildArtifact", () => {
  it("GivenAChangedScreen_WhenBuilt_ThenARowWithBothAttachedImages", () => {
    const out = buildArtifact({ screens: [{ name: "board.png", isNew: false }] });
    expect(out.startsWith("# Before and after\n")).toBe(true);
    expect(out).toContain(
      "| `board.png` | ![before](before-board.png) | ![after](after-board.png) |",
    );
  });

  it("GivenANewScreen_WhenBuilt_ThenBeforeSaysNew", () => {
    expect(buildArtifact({ screens: [{ name: "inbox.png", isNew: true }] })).toContain(
      "| `inbox.png` | new | ![after](after-inbox.png) |",
    );
  });

  it("GivenSeveralScreensAndANote_WhenBuilt_ThenSortedRowsUnderTheNote", () => {
    const out = buildArtifact({
      screens: [
        { name: "b.png", isNew: false },
        { name: "a.png", isNew: false },
      ],
      note: "Information only.",
    });
    expect(out.indexOf("Information only.")).toBeLessThan(out.indexOf("| Screen |"));
    expect(out.indexOf("`a.png`")).toBeLessThan(out.indexOf("`b.png`"));
  });

  it("GivenNoScreenOrOnlyUnsafeNames_WhenBuilt_ThenNull", () => {
    expect(buildArtifact({ screens: [] })).toBeNull();
    expect(buildArtifact({ screens: [{ name: "a|b.png", isNew: false }] })).toBeNull();
    expect(buildArtifact({ screens: [{ name: "../x.png", isNew: true }] })).toBeNull();
  });
});

describe("buildLink", () => {
  it("GivenAPr_WhenBuilt_ThenOneMarkedLineToItsArtifactsTab", () => {
    const out = buildLink({ owner: "o", repo: "r", number: 7, count: 2 });
    const lines = out.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(START);
    expect(lines[2]).toBe(END);
    expect(lines[1]).toContain("2 changed screens");
    expect(lines[1]).toContain("(https://github.com/o/r/pull/7/artifacts)");
    expect(out).not.toContain("|");
    expect(buildLink({ owner: "o", repo: "r", number: 7, count: 1 })).toContain(
      "1 changed screen ",
    );
  });

  it("GivenABadRepoOrNumber_WhenBuilt_ThenItThrows", () => {
    expect(() => buildLink({ owner: "o/x", repo: "r", number: 7, count: 1 })).toThrow(/bad repo/);
    expect(() => buildLink({ owner: "o", repo: "r", number: "7)", count: 1 })).toThrow(/bad PR/);
  });
});

describe("replaceSection", () => {
  const section = `${START}\n**Before and after:** link\n${END}`;

  it("GivenNoSection_WhenReplaced_ThenAppended", () => {
    expect(replaceSection("Note\n", section)).toBe(`Note\n\n${section}`);
  });

  it("GivenAnOldTable_WhenReplaced_ThenTheLinkTakesItsPlace", () => {
    const body = `Top\n\n${START}\n## Before and after\n| a | b |\n${END}\n\nBottom`;
    expect(replaceSection(body, section)).toBe(`Top\n\n${section}\n\nBottom`);
  });

  it("GivenASectionAndNoNewOne_WhenReplaced_ThenRemoved", () => {
    expect(replaceSection(`Top\n\n${START}\nold\n${END}\n\nBottom`, null)).toBe("Top\n\nBottom");
    expect(replaceSection("Top", null)).toBe("Top");
    expect(replaceSection(null, null)).toBe("");
  });
});
