import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  findGlossaryDir,
  glossaryBans,
  loadGlossary,
  parseSection,
  parseTerm,
  renderGlossary,
  splitFile,
} from "./glossary.mjs";

const term = (fields, meaning = "What it means.") =>
  `---\n${fields.join("\n")}\n---\n\n${meaning}\n`;
const section = (title, order, extra = "") => `---\norder: ${order}\n---\n\n# ${title}\n${extra}`;

/** A temp repo whose glossary folder (`docs/glossary/` by default) holds `files`. */
const repo = (files, base = "docs/glossary") => {
  const dir = mkdtempSync(join(tmpdir(), "glossary-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, base, path)), { recursive: true });
    writeFileSync(join(dir, base, path), text);
  }
  return dir;
};

describe("parseTerm", () => {
  it("GivenBannedLines_WhenParsed_ThenEachKeepsItsWordToUse", () => {
    const parsed = parseTerm(
      term([
        "term: Ticket",
        "order: 2",
        "banned: stor(y|ies) => ticket",
        "banned: sub-?tasks? => child ticket",
      ]),
    );
    expect(parsed).toEqual({
      term: "Ticket",
      order: 2,
      meaning: "What it means.",
      banned: [
        { banned: "stor(y|ies)", use: "ticket" },
        { banned: "sub-?tasks?", use: "child ticket" },
      ],
    });
  });

  it("GivenBannedLineWithoutWord_WhenParsed_ThenUsesTheTerm", () => {
    expect(parseTerm(term(["term: Milestone", "banned: sprints?"])).banned).toEqual([
      { banned: "sprints?", use: "Milestone" },
    ]);
  });

  it("GivenRegexWithColonOrLookbehind_WhenParsed_ThenKeepsItWhole", () => {
    expect(
      parseTerm(term(["term: Your computer", "banned: (?<!local )runners? => you"])).banned,
    ).toEqual([{ banned: "(?<!local )runners?", use: "you" }]);
  });

  it("GivenDashesMidLine_WhenParsed_ThenKeepsReadingFrontmatter", () => {
    const parsed = parseTerm(term(["term: A", "banned: a---b => x", "banned: later => y"]));
    expect(parsed.banned).toEqual([
      { banned: "a---b", use: "x" },
      { banned: "later", use: "y" },
    ]);
  });

  it("GivenEmptyFrontmatter_WhenSplit_ThenHasNoFieldsAndKeepsBody", () => {
    expect(splitFile("---\n---\n\nBody.\n")).toEqual({ fields: [], body: "Body." });
    expect(() => parseTerm("---\n---\n\nBody.\n")).toThrow(/term:/);
  });

  it("GivenNoOrder_WhenParsed_ThenSortsLast", () => {
    expect(parseTerm(term(["term: A"])).order).toBe(Number.POSITIVE_INFINITY);
  });

  it.each([
    ["no term", term(["order: 1"]), /term:/],
    ["no meaning", term(["term: A"], ""), /meaning/],
    ["bad order", term(["term: A", "order: first"]), /not a number/],
    ["bad regex", term(["term: A", "banned: (open => a"]), /not a valid regex/],
    ["empty word", term(["term: A", "banned: x => "]), /=> <word>/],
    ["no colon", term(["term: A", "just text"]), /key: value/],
  ])("Given%s_WhenParsed_ThenThrows", (_name, text, error) => {
    expect(() => parseTerm(text)).toThrow(error);
  });
});

describe("parseSection", () => {
  it("GivenColumnAndIntro_WhenParsed_ThenReturnsThem", () => {
    const text = "---\norder: 3\ncolumn: Type\n---\n\n# Ticket types\n\nWhat a ticket is.\n";
    expect(parseSection(text)).toEqual({
      title: "Ticket types",
      order: 3,
      column: "Type",
      intro: "What a ticket is.",
    });
  });

  it("GivenNoHeading_WhenParsed_ThenThrows", () => {
    expect(() => parseSection("---\norder: 1\n---\n\nno heading\n")).toThrow(/section title/);
  });
});

describe("loadGlossary", () => {
  it("GivenSectionsAndTerms_WhenLoaded_ThenSortsByOrderThenName", () => {
    const dir = repo({
      "README.md": "# Glossary\n\nIntro.\n",
      "b/README.md": section("Second", 2),
      "a/README.md": section("First", 1, "\nAbout these.\n"),
      "a/zeta.md": term(["term: Zeta", "order: 1"]),
      "a/alpha.md": term(["term: Alpha"]),
      "a/beta.md": term(["term: Beta"]),
    });
    const glossary = loadGlossary(findGlossaryDir(dir));
    expect(glossary.errors).toEqual([]);
    expect(glossary.sections.map((s) => [s.title, s.terms.map((t) => t.term)])).toEqual([
      ["First", ["Zeta", "Alpha", "Beta"]],
      ["Second", []],
    ]);
    expect(renderGlossary(glossary)).toBe(
      [
        "# Glossary\n\nIntro.",
        "## First",
        "About these.",
        "| Term | Meaning |\n| --- | --- |\n| **Zeta** | What it means. |\n| **Alpha** | What it means. |\n| **Beta** | What it means. |",
        "## Second",
      ].join("\n\n"),
    );
  });

  it("GivenSameTermTwice_WhenLoaded_ThenErrorNamesBothFiles", () => {
    const dir = repo({
      "README.md": "# G\n",
      "a/README.md": section("A", 1),
      "a/one.md": term(["term: Ticket"]),
      "a/two.md": term(["term: Ticket"]),
    });
    expect(loadGlossary(findGlossaryDir(dir)).errors).toEqual([
      'a/two.md and a/one.md both name "Ticket"',
    ]);
  });

  it("GivenMalformedFiles_WhenLoaded_ThenErrorsNameEachFile", () => {
    const dir = repo({
      "a/README.md": "no heading",
      "b/README.md": section("B", 1),
      "b/x.md": "---\n---\n",
    });
    expect(loadGlossary(findGlossaryDir(dir)).errors).toEqual([
      "README.md: missing (the page's title and intro)",
      expect.stringMatching(/^a\/README\.md: /),
      expect.stringMatching(/^b\/x\.md: needs a `term:`/),
    ]);
  });

  it("GivenPipeInMeaning_WhenRendered_ThenEscapesIt", () => {
    const dir = repo({
      "README.md": "# G\n",
      "a/README.md": section("A", 1),
      "a/x.md": term(["term: X"], "a | b"),
    });
    expect(renderGlossary(loadGlossary(findGlossaryDir(dir)))).toContain("| **X** | a \\| b |");
  });
});

describe("glossaryBans", () => {
  it("GivenArchitectureFolder_WhenRead_ThenReturnsEveryTermsBans", () => {
    const dir = repo(
      {
        "README.md": "# G\n",
        "a/README.md": section("A", 1),
        "a/ticket.md": term(["term: Ticket", "banned: stor(y|ies) => ticket"]),
        "a/milestone.md": term(["term: Milestone", "banned: sprints? => milestone"]),
      },
      "docs/architecture/glossary",
    );
    expect(glossaryBans(dir)).toEqual([
      { banned: "sprints?", use: "milestone" },
      { banned: "stor(y|ies)", use: "ticket" },
    ]);
  });

  it("GivenMalformedFile_WhenRead_ThenThrows", () => {
    const dir = repo({
      "README.md": "# G\n",
      "a/README.md": section("A", 1),
      "a/x.md": term(["order: 1"]),
    });
    expect(() => glossaryBans(dir)).toThrow(/a\/x\.md/);
  });

  it("GivenNoGlossaryFolder_WhenRead_ThenThrows", () => {
    expect(() => glossaryBans(mkdtempSync(join(tmpdir(), "glossary-")))).toThrow(
      /no glossary folder/,
    );
  });
});

describe("this repo's glossary", () => {
  it("GivenTheRepo_WhenLoaded_ThenEveryFileParsesAndBansExist", () => {
    const glossary = loadGlossary(findGlossaryDir("."));
    expect(glossary.errors).toEqual([]);
    expect(glossaryBans(".").length).toBeGreaterThan(0);
  });

  it("GivenTheTemplateSeed_WhenLoaded_ThenParsesWithNoTerms", () => {
    const glossary = loadGlossary("template/docs/glossary");
    expect(glossary.errors).toEqual([]);
    expect(glossary.sections.map((s) => s.title)).toEqual(["Terms"]);
  });
});

describe("cli", () => {
  it("GivenMalformedGlossary_WhenRun_ThenExitsOne", () => {
    const dir = repo({ "README.md": "# G\n", "a/README.md": section("A", 1), "a/x.md": "nothing" });
    const run = spawnSync("node", ["scripts/glossary.mjs", join(dir, "docs/glossary")], {
      encoding: "utf8",
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("glossary: a/x.md");
  });

  it("GivenTheRepo_WhenRun_ThenPrintsThePage", () => {
    const run = spawnSync("node", ["scripts/glossary.mjs"], { encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stdout).toContain("| **Ticket** |");
  });
});
