import { describe, expect, it } from "vitest";
import { END, START, buildTable, rawUrl, replaceSection } from "./screenshot-table.mjs";

const SHA = "c".repeat(40);
const table = (screens, over = {}) =>
  buildTable({ owner: "o", repo: "r", sha: SHA, folder: "pr-7", screens, ...over });

describe("buildTable", () => {
  it("GivenAChangedScreen_WhenBuilt_ThenARowWithBothStoredImagesPinnedToTheStorageCommit", () => {
    const out = table([{ name: "board.png", isNew: false }]);
    expect(out.startsWith(START)).toBe(true);
    expect(out.endsWith(END)).toBe(true);
    expect(out).toContain(
      `| \`board.png\` | ![before](https://raw.githubusercontent.com/o/r/${SHA}/pr-7/before/board.png) | ![after](https://raw.githubusercontent.com/o/r/${SHA}/pr-7/after/board.png) |`,
    );
  });

  it("GivenANewScreen_WhenBuilt_ThenBeforeSaysNew", () => {
    expect(table([{ name: "inbox.png", isNew: true }])).toContain(
      `| \`inbox.png\` | new | ![after](${rawUrl({ owner: "o", repo: "r" }, SHA, "pr-7/after/inbox.png")}) |`,
    );
  });

  it("GivenSeveralScreensAndANote_WhenBuilt_ThenSortedRowsUnderTheNote", () => {
    const out = table(
      [
        { name: "b.png", isNew: false },
        { name: "a.png", isNew: false },
      ],
      { note: "Information only." },
    );
    expect(out.indexOf("Information only.")).toBeLessThan(out.indexOf("| Screen |"));
    expect(out.indexOf("`a.png`")).toBeLessThan(out.indexOf("`b.png`"));
  });

  it("GivenNoScreenOrOnlyUnsafeNames_WhenBuilt_ThenNull", () => {
    expect(table([])).toBeNull();
    expect(table([{ name: "a|b.png", isNew: false }])).toBeNull();
    expect(table([{ name: "../x.png", isNew: true }])).toBeNull();
  });

  it("GivenABadRepoShaOrFolder_WhenBuilt_ThenItThrows", () => {
    const one = [{ name: "a.png", isNew: false }];
    expect(() => table(one, { owner: "o/x" })).toThrow(/bad repo/);
    expect(() => table(one, { sha: "abc" })).toThrow(/full SHA/);
    expect(() => table(one, { folder: "../pr-7" })).toThrow(/bad folder/);
  });
});

describe("replaceSection", () => {
  const section = `${START}\n## Before and after\n${END}`;

  it("GivenNoTable_WhenReplaced_ThenAppended", () => {
    expect(replaceSection("Note\n", section)).toBe(`Note\n\n${section}`);
  });

  it("GivenATable_WhenReplaced_ThenSwappedInPlace", () => {
    const body = `Top\n\n${START}\nold\n${END}\n\nBottom`;
    expect(replaceSection(body, section)).toBe(`Top\n\n${section}\n\nBottom`);
  });

  it("GivenATableAndNoNewOne_WhenReplaced_ThenRemoved", () => {
    expect(replaceSection(`Top\n\n${START}\nold\n${END}\n\nBottom`, null)).toBe("Top\n\nBottom");
    expect(replaceSection("Top", null)).toBe("Top");
    expect(replaceSection(null, null)).toBe("");
  });
});
