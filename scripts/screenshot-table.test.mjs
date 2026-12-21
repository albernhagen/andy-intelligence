import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { END, START, buildLink, buildPage, replaceSection } from "./screenshot-table.mjs";

const OLD = Buffer.from("old");
const NEW = Buffer.from("new");
const b64 = (buf) => `data:image/png;base64,${buf.toString("base64")}`;
const URL = "https://github.com/o/r/pull/7/artifacts";

describe("buildPage", () => {
  it("GivenAChangedScreen_WhenBuilt_ThenARowWithBothImagesInline", () => {
    const out = buildPage({ screens: [{ name: "board.png", before: OLD, after: NEW }] });
    expect(out).toContain("<code>board.png</code>");
    expect(out).toContain(`alt="before: board.png" src="${b64(OLD)}"`);
    expect(out).toContain(`alt="after: board.png" src="${b64(NEW)}"`);
  });

  it("GivenANewScreen_WhenBuilt_ThenBeforeSaysNew", () => {
    const out = buildPage({ screens: [{ name: "inbox.png", before: null, after: NEW }] });
    expect(out).toContain("<td><code>inbox.png</code></td><td>new</td>");
  });

  it("GivenSeveralScreensAndANote_WhenBuilt_ThenSortedRowsUnderTheEscapedNote", () => {
    const out = buildPage({
      screens: [
        { name: "b.png", before: OLD, after: NEW },
        { name: "a.png", before: OLD, after: NEW },
      ],
      note: "Information only <b>&</b>.",
    });
    expect(out).toContain("<p>Information only &lt;b&gt;&amp;&lt;/b&gt;.</p>");
    expect(out.indexOf("<p>")).toBeLessThan(out.indexOf("<table>"));
    expect(out.indexOf("a.png")).toBeLessThan(out.indexOf("b.png"));
  });

  it("GivenAnyScreen_WhenBuilt_ThenNoScriptAndNoOutsideUrl", () => {
    const out = buildPage({ screens: [{ name: "a.png", before: OLD, after: NEW }] });
    expect(out).not.toMatch(/<script|https?:/i);
  });

  it("GivenNoScreenOrOnlyUnsafeNames_WhenBuilt_ThenNull", () => {
    expect(buildPage({ screens: [] })).toBeNull();
    expect(buildPage({ screens: [{ name: "a<b.png", before: null, after: NEW }] })).toBeNull();
    expect(buildPage({ screens: [{ name: "../x.png", before: null, after: NEW }] })).toBeNull();
  });
});

describe("buildLink", () => {
  it("GivenChangedScreens_WhenBuilt_ThenOneLineBetweenTheMarkersLinkingTheTab", () => {
    const out = buildLink({ url: URL, screens: 3, shortSha: "bbbbbbb" });
    const lines = out.split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(START);
    expect(lines[2]).toBe(END);
    expect(lines[1]).toContain(
      `3 changed screens at bbbbbbb, on this PR's [Artifacts tab](${URL})`,
    );
    expect(lines[1]).toContain("fails no check");
    expect(buildLink({ url: URL, screens: 1, shortSha: "bbbbbbb" })).toContain("1 changed screen ");
  });

  it("GivenALinkOffGithubOrBadCounts_WhenBuilt_ThenItThrows", () => {
    expect(() =>
      buildLink({ url: "https://evil.example/o/r/pull/7/", screens: 1, shortSha: "bbbbbbb" }),
    ).toThrow(/github/);
    expect(() => buildLink({ url: URL, screens: 0, shortSha: "bbbbbbb" })).toThrow(/screen/);
    expect(() => buildLink({ url: URL, screens: 1, shortSha: "x)" })).toThrow(/commit/);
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
