import { render, screen, within } from "@testing-library/react";
import type { MergeEvidence as Evidence } from "@andy/contracts";
import { describe, expect, it } from "vitest";
import { MergeEvidence, checksSummary, reviewLine } from "./MergeEvidence";

/** AI-548: the merge card shows the quality evidence, each line linking to its source. */

const PR = "https://github.com/albernhagen/andy-intelligence/pull/9";
const run = (n: number) => `https://github.com/albernhagen/andy-intelligence/runs/${n}`;

const evidence: Evidence = {
  headSha: "abc1234",
  checks: [
    { name: "check", state: "passed", url: run(1) },
    { name: "ui", state: "failed", url: run(2) },
  ],
  reviews: [
    { name: "adversarial-review", state: "passed", url: run(3), openFindings: 0 },
    { name: "security-review", state: "passed", url: run(4), openFindings: 1 },
  ],
  diff: { files: 12, additions: 1340, deletions: 21, url: `${PR}/files` },
  risk: { level: "medium", reason: "Touches the inbox." },
  coverage: { percent: 87.5, text: "87.5% (7 of 8)", url: run(5) },
  missing: [],
};

const link = (name: RegExp) => screen.getByRole("link", { name }).getAttribute("href");

describe("merge evidence", () => {
  it("GivenFullEvidence_WhenRendered_ThenEachLineLinksToItsSourceOnGitHub", () => {
    render(<MergeEvidence evidence={evidence} prUrl={PR} />);
    expect(screen.getByText("1 failed · 1 of 2 passed")).toBeTruthy();
    expect(link(/^ui/)).toBe(run(2));
    expect(link(/Adversarial: passed · 0 open findings/)).toBe(run(3));
    expect(link(/Security: passed · 1 open finding$/)).toBe(run(4));
    expect(link(/12 files · \+1,340 −21/)).toBe(`${PR}/files`);
    expect(link(/87\.5% of changed lines run in tests \(CI-reported\)/)).toBe(run(5));
    expect(screen.getByText("medium").className).toContain("capitalize");
    expect(screen.getByText(": Touches the inbox.")).toBeTruthy();
    expect(screen.queryByRole("note")).toBeNull();
  });

  it("GivenPartsCouldNotBeRead_WhenRendered_ThenItNamesThemAndLinksThePr", () => {
    render(
      <MergeEvidence
        evidence={{
          ...evidence,
          checks: null,
          reviews: null,
          coverage: null,
          risk: null,
          missing: ["checks", "reviews"],
        }}
        prUrl={PR}
      />,
    );
    const note = screen.getByRole("note");
    expect(note.textContent).toContain("Couldn't read checks, reviews.");
    expect(within(note).getByRole("link").getAttribute("href")).toBe(PR);
    expect(screen.getByText("not scored")).toBeTruthy();
    expect(screen.queryByText(/Coverage/)).toBeNull();
  });

  it("GivenNoCheckKnownFromACutShortListing_WhenRendered_ThenNoChecksRowButTheNote", () => {
    render(
      <MergeEvidence evidence={{ ...evidence, checks: [], missing: ["checks"] }} prUrl={PR} />,
    );
    expect(screen.queryByText("no required checks")).toBeNull();
    expect(screen.getByRole("note").textContent).toContain("Couldn't read checks.");
  });

  it("GivenNoReviewKnownFromACutShortListing_WhenRendered_ThenNoReviewsRow", () => {
    render(
      <MergeEvidence evidence={{ ...evidence, reviews: [], missing: ["reviews"] }} prUrl={PR} />,
    );
    expect(screen.queryByText("Reviews")).toBeNull();
    expect(screen.getByRole("note").textContent).toContain("Couldn't read reviews.");
  });

  it("GivenChecks_WhenSummarized_ThenProblemsLead", () => {
    expect(checksSummary([])).toBe("no required checks");
    expect(
      checksSummary([
        { name: "a", state: "running", url: PR },
        { name: "b", state: "passed", url: PR },
      ]),
    ).toBe("1 running · 1 of 2 passed");
    expect(
      reviewLine({ name: "security-review", state: "missing", url: PR, openFindings: null }),
    ).toBe("Security: not reported · findings unknown");
  });
});
