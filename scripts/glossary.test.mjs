import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  bannedTerms,
  check,
  generate,
  loadGlossary,
  parseDoc,
  renderGlossary,
} from "./glossary.mjs";

const REPO = join(import.meta.dirname, "..");

/** A throwaway repo with the given files under docs/glossary/. */
function fixture(files) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "glossary-"));
  const dir = join(root, "docs/glossary");
  mkdirSync(join(dir, "_sections"), { recursive: true });
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(join(dir, "_head.md"), "---\npage: docs/glossary.md\n---\n\n# Glossary\n");
  writeFileSync(join(dir, "_sections/01-a.md"), "---\ntitle: A\n---\n\nIntro.\n");
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return root;
}

const term = (name, extra = "") =>
  `---\nterm: ${name}\nsection: a\n${extra}---\n\nMeans ${name}.\n`;

describe("glossary generator", () => {
  it("renders each term file as a table row, sorted, with Prettier's padding", () => {
    const root = fixture({ "b.md": term("Beta"), "a.md": term("Alpha") });
    const page = renderGlossary(loadGlossary(root));
    expect(page).toBe(
      [
        "# Glossary",
        "",
        "## A",
        "",
        "Intro.",
        "",
        "| Term      | Meaning      |",
        "| --------- | ------------ |",
        "| **Alpha** | Means Alpha. |",
        "| **Beta**  | Means Beta.  |",
        "",
      ].join("\n"),
    );
  });

  it("reads banned synonyms from the term files", () => {
    const root = fixture({
      "a.md": term("Alpha", 'banned:\n  - "als? => alpha"\n  - "a[0-9] => alpha"\n'),
    });
    expect(bannedTerms(root)).toEqual([
      { banned: "als?", use: "alpha" },
      { banned: "a[0-9]", use: "alpha" },
    ]);
  });

  it("fails the check when the page is missing or stale, and passes once generated", () => {
    const root = fixture({ "a.md": term("Alpha") });
    expect(check(root)).toMatch(/out of date/);
    expect(generate(root)).toBe(true);
    expect(check(root)).toBeNull();
    expect(generate(root)).toBe(false);
    writeFileSync(join(root, "docs/glossary/a.md"), term("Alpha").replace("Means", "Is"));
    expect(check(root)).toMatch(/out of date/);
  });

  it("rejects a bad file with a message naming it", () => {
    expect(() => loadGlossary(fixture({ "a.md": "no frontmatter" }))).toThrow(/a\.md: must start/);
    expect(() =>
      loadGlossary(fixture({ "a.md": term("Alpha").replace("section: a", "section: z") })),
    ).toThrow(/section "z"/);
    expect(() => loadGlossary(fixture({ "a.md": term("Alpha"), "b.md": term("alpha") }))).toThrow(
      /two files/,
    );
    expect(() => loadGlossary(fixture({ "a.md": term("Alpha", 'banned:\n  - "x"\n') }))).toThrow(
      /regex => use/,
    );
  });

  it("parses a list in frontmatter", () => {
    expect(parseDoc('---\nterm: T\nbanned:\n  - "a => b"\n---\n\nBody\n').meta.banned).toEqual([
      "a => b",
    ]);
  });
});

describe("this repo's glossary", () => {
  it("has a generated page that is up to date (run `node scripts/glossary.mjs`)", () => {
    expect(check(REPO)).toBeNull();
  });

  it("has a managed-project seed page that is up to date", () => {
    expect(check(join(REPO, "template"))).toBeNull();
  });

  it("keeps every banned synonym the lint had", () => {
    expect(bannedTerms(REPO)).toHaveLength(22);
  });
});
