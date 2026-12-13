import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * AI-862: a section heading must not read like body text. Headings use `heading-section` or
 * `heading-group` (src/index.css, design-details.md "Type"); nothing in the app is all caps.
 */
const SRC = join(__dirname);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return e.name.endsWith(".tsx") && !e.name.includes(".test.") ? [path] : [];
  });
}

/** The body-sized heading classes the two utilities replaced. */
const BODY_SIZED =
  /<h[234]\b[^>]*className="(text-(xs|sm|md) font-(medium|semibold)|px-2 text-xs font-medium text-muted-foreground|text-xs font-medium text-muted-foreground)"/;

describe("heading styles", () => {
  const files = sources(SRC);

  it("GivenEverySection_WhenItsHeadingRenders_ThenItUsesAHeadingUtilityNotBodySizedText", () => {
    const offenders = files.flatMap((f) =>
      readFileSync(f, "utf8")
        .split("\n")
        .flatMap((line, i) => (BODY_SIZED.test(line) ? [`${relative(SRC, f)}:${i + 1}`] : [])),
    );
    // PageHeader's top-bar title, a question count and a split notice are not section headings;
    // RunnersPage goes with its page (AI-767).
    expect(
      offenders.filter(
        (o) =>
          !/^(components\/(PageHeader|DraftQuestions|BreakdownDraft)\.tsx|pages\/RunnersPage\.tsx)/.test(
            o,
          ),
      ),
    ).toEqual([]);
  });

  it("GivenAnyLabel_WhenItRenders_ThenItIsNeverAllCaps", () => {
    const caps = files.filter((f) => /\buppercase\b/.test(readFileSync(f, "utf8")));
    expect(caps.map((f) => relative(SRC, f))).toEqual([]);
  });
});
