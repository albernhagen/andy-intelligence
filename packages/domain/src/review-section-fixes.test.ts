import { WeeklyReviewOutput } from "@andy/contracts";
import { describe, expect, it, vi } from "vitest";
import { findingEvidence, proposeSectionFixes } from "./review-section-fixes";
import { sectionsOf } from "./sections";
import { weeklyReviewRun } from "./weekly-reviews";

const sectionsFake = () => ({
  propose: vi.fn(() => Promise.resolve(true)),
  pruneReviewFixes: vi.fn(() => Promise.resolve([])),
});

const covered = {
  title: "Components looks missing",
  severity: "medium" as const,
  evidence: "overview.md has a Components heading",
  section: "architecture.components" as const,
  mapTo: "docs/architecture/overview.md#components",
  proposedEdit: "A second copy",
};
const entry =
  'Map it in docs/sections.json instead of copying the text: "architecture.components": "docs/architecture/overview.md#components"';

describe("weekly review section fixes (AI-1298)", () => {
  it("GivenASectionAnotherDocCovers_WhenFixesAreProposed_ThenNoCopyIsStoredAndItsEarlierCopyDrops", async () => {
    const sections = sectionsFake();
    const stored = await proposeSectionFixes(sections, "p1", "architecture", {
      summary: "s",
      findings: [
        covered,
        {
          title: "lesser",
          severity: "low",
          evidence: "e",
          section: "architecture.components",
          proposedEdit: "Another copy",
        },
        {
          title: "data",
          severity: "low",
          evidence: "e",
          section: "architecture.data",
          proposedEdit: "Data text",
        },
      ],
    });

    expect(stored).toBe(1);
    expect(sections.propose.mock.calls).toEqual([["p1", "architecture.data", "Data text", "data"]]);
    // Components is not kept, so a review copy of it stored by an earlier week is dropped.
    expect(sections.pruneReviewFixes.mock.calls).toEqual([
      ["p1", sectionsOf("architecture"), new Set(["architecture.data"])],
    ]);
  });

  it("GivenAMapEntryForAnotherPagesSection_WhenFixesAreProposed_ThenItIsIgnored", async () => {
    const sections = sectionsFake();
    await proposeSectionFixes(sections, "p1", "product", {
      summary: "s",
      findings: [
        covered,
        { ...covered, section: "product.users", mapTo: null, proposedEdit: "Users text" },
      ],
    });
    expect(sections.propose.mock.calls).toEqual([
      ["p1", "product.users", "Users text", covered.title],
    ]);
  });

  it("GivenAMapEntry_WhenTheRunIsStored_ThenTheFindingsEvidenceNamesTheEntry", () => {
    const run = weeklyReviewRun({
      projectId: "p1",
      type: "architecture",
      week: "2026-12-07",
      runId: null,
      output: { summary: "s", findings: [covered] },
      at: "2026-12-07T06:00:00.000Z",
    });
    expect(run.findings[0]!.evidence).toBe(`${covered.evidence}\n\n${entry}`);
  });

  it("GivenAWorseCopyOnTheSameSection_WhenTheRunIsStored_ThenTheCopyWinsAndNoMapEntryIsNamed", async () => {
    const copy = { ...covered, title: "worse", severity: "high" as const, mapTo: null };
    const output = { summary: "s", findings: [covered, copy] };
    const sections = sectionsFake();
    await proposeSectionFixes(sections, "p1", "architecture", output);
    expect(sections.propose.mock.calls).toEqual([
      ["p1", "architecture.components", covered.proposedEdit, "worse"],
    ]);
    const run = weeklyReviewRun({
      projectId: "p1",
      type: "architecture",
      week: "2026-12-07",
      runId: null,
      output,
      at: "2026-12-07T06:00:00.000Z",
    });
    expect(run.findings.map((f) => f.evidence)).toEqual([covered.evidence, covered.evidence]);
  });

  it("GivenEvidenceAtTheCap_WhenItNamesAMapEntry_ThenTheEntryStillFits", () => {
    const evidence = findingEvidence(
      "architecture",
      { ...covered, evidence: "x".repeat(2000) },
      true,
    );
    expect(evidence).toHaveLength(2000);
    expect(evidence.endsWith(entry)).toBe(true);
    // A section of another page is not this review's to map.
    expect(findingEvidence("product", covered, true)).toBe(covered.evidence);
  });

  it("GivenAMapEntryOutsideDocs_WhenTheResultIsChecked_ThenItIsRejected", () => {
    const result = WeeklyReviewOutput.safeParse({
      summary: "s",
      findings: [{ ...covered, mapTo: "apps/api/README.md" }],
    });
    expect(result.success).toBe(false);
  });
});
