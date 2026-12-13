import { describe, expect, it } from "vitest";
import { buildBrief } from "./brief-build";
import { briefTrimmed } from "./brief-trim";
import { countWords } from "./brief";

/** AI-744: the brief rebuilt from the Product page's sections. */

const BRIEF = [
  "# Project brief — Trail log",
  "## Idea",
  "Old idea.",
  "## Vision",
  "Keep this vision.",
  "## Goals and non-goals",
  "Old goals.",
  "",
].join("\n\n");

const change = (sectionId: "product.overview" | "product.goals", markdown: string) => ({
  sectionId,
  path: `docs/product/${sectionId.split(".")[1]}.md`,
  markdown,
});

describe("buildBrief", () => {
  it("GivenAnOverviewChange_WhenBuilt_ThenOnlyTheIdeaSectionChanges", () => {
    const out = buildBrief(BRIEF, [change("product.overview", "# Overview\n\nA trail log.")]);
    expect(out).toContain("## Idea\n\nOverview\n\nA trail log.");
    expect(out).toContain("## Vision\n\nKeep this vision.");
    expect(out).toContain("## Goals and non-goals\n\nOld goals.");
    expect(out).not.toContain("# Overview\n");
  });

  it("GivenTextOverTheCap_WhenBuilt_ThenItIsCutToTheCapAndReported", () => {
    const long = Array.from({ length: 400 }, (_, i) => `w${i}`).join(" ");
    const changes = [change("product.goals", long)];
    const out = buildBrief(BRIEF, changes);
    const body = /## Goals and non-goals\n\n([\s\S]*?)\n*$/.exec(out)![1]!;
    expect(countWords(body)).toBe(300);
    expect(briefTrimmed(changes)).toEqual(["Goals and non-goals"]);
  });

  it("GivenTextWithinTheCapOrMappedIntoTheBrief_WhenChecked_ThenNothingIsTrimmed", () => {
    expect(briefTrimmed([change("product.goals", "Short.")])).toEqual([]);
    const long = Array.from({ length: 400 }, () => "w").join(" ");
    const mapped = { ...change("product.goals", long), path: "docs/product/brief.md#goals" };
    expect(briefTrimmed([mapped])).toEqual([]);
  });

  it("GivenFencesAndHeadings_WhenBuilt_ThenTheySpawnNoBriefSections", () => {
    const out = buildBrief(BRIEF, [change("product.goals", "## Extra\n```\ncode\n```")]);
    expect(out).not.toContain("## Extra");
    expect(out).not.toContain("```");
  });
});
