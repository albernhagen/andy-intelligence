import { describe, expect, it } from "vitest";
import {
  END,
  START,
  artifactNumberIn,
  artifactsUrl,
  buildFailure,
  buildLink,
  buildReport,
  replaceSection,
  stagedName,
} from "./screenshot-table.mjs";

const SHA = "c".repeat(40);
const link = (over = {}) =>
  buildLink({ owner: "o", repo: "r", pr: 7, sha: SHA, number: 12, count: 2, ...over });

describe("buildReport", () => {
  it("GivenAChangedScreen_WhenBuilt_ThenARowWithBothStagedImages", () => {
    const out = buildReport({ screens: [{ name: "board.png", isNew: false }] });
    expect(out).toContain(
      "| `board.png` | ![before](before-board.png) | ![after](after-board.png) |",
    );
    expect(stagedName("after", "board.png")).toBe("after-board.png");
  });

  it("GivenANewScreen_WhenBuilt_ThenBeforeSaysNew", () => {
    expect(buildReport({ screens: [{ name: "inbox.png", isNew: true }] })).toContain(
      "| `inbox.png` | new | ![after](after-inbox.png) |",
    );
  });

  it("GivenSeveralScreensAndANote_WhenBuilt_ThenSortedRowsUnderTheNote", () => {
    const out = buildReport({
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
    expect(buildReport({ screens: [] })).toBeNull();
    expect(buildReport({ screens: [{ name: "a|b.png", isNew: false }] })).toBeNull();
    expect(buildReport({ screens: [{ name: "../x.png", isNew: true }] })).toBeNull();
  });
});

describe("buildLink", () => {
  it("GivenAPublishedArtifact_WhenBuilt_ThenOneLineToTheArtifactsTabAndItsNumberHidden", () => {
    const out = link();
    expect(out.startsWith(START)).toBe(true);
    expect(out.endsWith(END)).toBe(true);
    expect(out).toContain("2 screens look different at ccccccc");
    expect(out).toContain("[Artifacts tab](https://github.com/o/r/pull/7/artifacts)");
    expect(out).not.toContain("![");
    expect(artifactNumberIn(`Top\n\n${out}\n\nBottom`)).toBe(12);
    expect(link({ count: 1 })).toContain("1 screen looks");
  });

  it("GivenBadInputs_WhenBuilt_ThenItThrows", () => {
    expect(() => link({ owner: "o/x" })).toThrow(/bad repo/);
    expect(() => link({ sha: "abc" })).toThrow(/full SHA/);
    expect(() => link({ number: 0 })).toThrow(/artifact number/);
    expect(() => artifactsUrl({ owner: "o", repo: "r", pr: "7" })).toThrow(/PR number/);
  });
});

describe("buildFailure", () => {
  it("GivenARunUrl_WhenBuilt_ThenItLinksTheRun", () => {
    const url = "https://github.com/o/r/actions/runs/42";
    const out = buildFailure({ sha: SHA, runUrl: url });
    expect(out).toContain(`could not be published; see [the report run](${url})`);
    expect(artifactNumberIn(out)).toBeNull();
  });

  it("GivenAnOddRunUrl_WhenBuilt_ThenNoLink", () => {
    expect(buildFailure({ sha: SHA, runUrl: "javascript:x" })).not.toContain("](");
  });
});

describe("artifactNumberIn", () => {
  it("GivenNoSectionOrAMarkOutsideIt_ThenNull", () => {
    expect(artifactNumberIn("")).toBeNull();
    expect(artifactNumberIn(null)).toBeNull();
    expect(artifactNumberIn("<!-- before-after:artifact 5 -->")).toBeNull();
    expect(artifactNumberIn(`${START}\n| old | table |\n${END}`)).toBeNull();
  });
});

describe("replaceSection", () => {
  const section = `${START}\nline\n${END}`;

  it("GivenNoSection_WhenReplaced_ThenAppended", () => {
    expect(replaceSection("Note\n", section)).toBe(`Note\n\n${section}`);
  });

  it("GivenAnOldTable_WhenReplaced_ThenSwappedInPlace", () => {
    const body = `Top\n\n${START}\n## Before and after\n| a | b |\n${END}\n\nBottom`;
    expect(replaceSection(body, section)).toBe(`Top\n\n${section}\n\nBottom`);
  });

  it("GivenASectionAndNoNewOne_WhenReplaced_ThenRemoved", () => {
    expect(replaceSection(`Top\n\n${START}\nold\n${END}\n\nBottom`, null)).toBe("Top\n\nBottom");
    expect(replaceSection("Top", null)).toBe("Top");
    expect(replaceSection(null, null)).toBe("");
  });
});
