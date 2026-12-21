import { describe, expect, it } from "vitest";
import {
  SECTION_MAX_DOC_READS,
  parseFeatureDoc,
  parseGlossaryGroup,
  parseGlossaryTerm,
  readFeatureDocs,
  readGlossary,
} from "./section-docs";

const FEATURE = [
  "# Merge queue",
  "",
  "Merges clean PRs one at a time.",
  "",
  "**How it works:** a lock per repo.",
  "",
  "**How to use:** open Merges.",
  "",
  "**Limits:** one at a time.",
].join("\n");

const reader = (files: Record<string, string>) => async (path: string) => files[path] ?? null;

describe("parseFeatureDoc", () => {
  it("GivenAFeatureDoc_WhenParsed_ThenItsTitleWhatItDoesAndHowToUseLine", () => {
    expect(parseFeatureDoc("docs/features/merge-queue.md", FEATURE)).toEqual({
      path: "docs/features/merge-queue.md",
      name: "merge-queue.md",
      title: "Merge queue",
      howItWorks: "Merges clean PRs one at a time.",
      howToUse: "open Merges.",
      wellFormed: true,
    });
  });

  it("GivenAHowToUseLabelOverAList_WhenParsed_ThenTheListUpToTheNextBlankLine", () => {
    const text = "# X\n\nDoes x.\n\n**How to use:**\n\n- one\n- two\n\nLater notes.";
    const doc = parseFeatureDoc("docs/features/x.md", text);
    expect(doc.howToUse).toBe("- one\n- two");
    expect(doc.wellFormed).toBe(true);
  });

  it.each([
    ["no title line", "Merges PRs.\n\n**How to use:** open it."],
    ["no How to use line", "# Merge queue\n\nMerges PRs."],
  ])("GivenADocWith_%s_WhenParsed_ThenNotWellFormedButStillListed", (_, text) => {
    const doc = parseFeatureDoc("docs/features/x.md", text);
    expect(doc.wellFormed).toBe(false);
    expect(doc.name).toBe("x.md");
    expect(doc.howItWorks).toContain("Merges PRs.");
  });
});

describe("readFeatureDocs", () => {
  it("GivenAFolder_WhenRead_ThenOneRowPerDocByFileNameWithoutTheReadmeAndUnreadableOnesSkipped", async () => {
    const files = {
      "docs/features/b.md": FEATURE,
      "docs/features/a.md": "no title",
      "docs/features/README.md": "# Features",
    };
    const r = await readFeatureDocs(
      "docs/features",
      ["README.md", "b.md", "a.md", "c.md", "notes.txt"],
      reader(files),
    );
    expect(r.features.map((f) => [f.name, f.wellFormed])).toEqual([
      ["a.md", false],
      ["b.md", true],
    ]);
    expect(r.skipped).toEqual(["docs/features/c.md"]);
    expect(r.truncated).toBe(false);
  });

  it("GivenAFailingRead_WhenRead_ThenThatFileIsSkippedAndTheRestShow", async () => {
    const read = async (path: string) => {
      if (path.endsWith("a.md")) throw new Error("rate limited");
      return FEATURE;
    };
    const r = await readFeatureDocs("docs/features", ["a.md", "b.md"], read);
    expect(r.features.map((f) => f.name)).toEqual(["b.md"]);
    expect(r.skipped).toEqual(["docs/features/a.md"]);
    expect(r.failed).toEqual(["docs/features/a.md"]);
  });

  it("GivenMoreDocsThanTheReadCap_WhenRead_ThenTheFirstByFileNameAndTruncated", async () => {
    const names = Array.from(
      { length: SECTION_MAX_DOC_READS + 3 },
      (_, i) => `${String(i).padStart(4, "0")}.md`,
    );
    let reads = 0;
    const r = await readFeatureDocs("docs/features", names, async () => {
      reads++;
      return FEATURE;
    });
    expect(reads).toBe(SECTION_MAX_DOC_READS);
    expect(r.features).toHaveLength(SECTION_MAX_DOC_READS);
    expect(r.features[0]?.name).toBe("0000.md");
    expect(r.truncated).toBe(true);
  });
});

describe("glossary parsing", () => {
  it("GivenATermFile_WhenParsed_ThenTermMeaningAndOrder", () => {
    const text =
      "---\nterm: Anchor\norder: 2\nbanned: \\bpin\\b => anchor\n---\n\nWhat a chat is about.";
    expect(parseGlossaryTerm("g/chat/anchor.md", text)).toEqual({
      term: "Anchor",
      meaning: "What a chat is about.",
      path: "g/chat/anchor.md",
      order: 2,
    });
    expect(() => parseGlossaryTerm("x", "---\norder: 1\n---\nNo term.")).toThrow("term");
  });

  it("GivenAGroupReadme_WhenParsed_ThenTitleAndOrder", () => {
    expect(parseGlossaryGroup("---\norder: 6\n---\n\n# Chat\n\nIntro.")).toEqual({
      title: "Chat",
      intro: "Intro.",
      order: 6,
    });
    expect(() => parseGlossaryGroup("no heading")).toThrow();
  });
});

describe("readGlossary", () => {
  const G = "docs/glossary";
  const files: Record<string, string> = {
    [`${G}/README.md`]: "# Glossary\n\n**Banned synonyms** (ESLint glossary/terms)",
    [`${G}/chat/README.md`]: "---\norder: 2\n---\n# Chat",
    [`${G}/chat/anchor.md`]: "---\nterm: Anchor\norder: 2\n---\nWhat a chat is about.",
    [`${G}/chat/chat.md`]: "---\nterm: Chat\norder: 1\n---\nThe drawer.",
    [`${G}/chat/broken.md`]: "---\norder: 3\n---\nNo term line.",
    [`${G}/merging/README.md`]: "---\norder: 1\n---\n# Merging",
    [`${G}/merging/gate.md`]: "---\nterm: Gate\n---\nThe check before a merge.",
    [`${G}/nohead/README.md`]: "no title",
    [`${G}/nohead/x.md`]: "---\nterm: X\n---\nx.",
    [`${G}/merging/deep/y.md`]: "---\nterm: Y\n---\ny.",
    "docs/other/z.md": "---\nterm: Z\n---\nz.",
  };

  it("GivenTheGlossaryFolder_WhenRead_ThenGroupsAndTermsInTheGlossarysOrderWithoutTheReadmeNotes", async () => {
    const r = await readGlossary(G, Object.keys(files), reader(files));
    expect(r.glossary).toEqual([
      {
        title: "Merging",
        intro: "",
        path: `${G}/merging/`,
        terms: [
          { term: "Gate", meaning: "The check before a merge.", path: `${G}/merging/gate.md` },
        ],
      },
      {
        title: "Chat",
        intro: "",
        path: `${G}/chat/`,
        terms: [
          { term: "Chat", meaning: "The drawer.", path: `${G}/chat/chat.md` },
          { term: "Anchor", meaning: "What a chat is about.", path: `${G}/chat/anchor.md` },
        ],
      },
    ]);
    expect(JSON.stringify(r.glossary)).not.toContain("Banned synonyms");
    expect(r.skipped).toEqual([`${G}/chat/broken.md`, `${G}/nohead/README.md`, `${G}/nohead/x.md`]);
    expect(r.failed).toEqual([]);
    expect(r.truncated).toBe(false);
  });
});
