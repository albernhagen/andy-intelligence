import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FeatureDoc } from "@andy/contracts";
import { FeatureList, GlossaryList, featureMatches } from "@/components/SectionDocs";

const doc = (
  name: string,
  title: string | null,
  howItWorks: string,
  howToUse = "Open it.",
): FeatureDoc => ({
  path: `docs/features/${name}`,
  name,
  title,
  howItWorks,
  howToUse,
  wellFormed: title !== null,
});

const FEATURES = [
  doc("board.md", "Board", "Lanes of work."),
  doc("merge-queue.md", "Merge queue", "Merges clean PRs one at a time."),
  doc("notes.md", null, "Loose notes."),
];

describe("featureMatches", () => {
  it("GivenAWord_WhenMatched_ThenTitleFileNameAndTextCountInAnyCase", () => {
    expect(featureMatches(FEATURES[1]!, "QUEUE")).toBe(true);
    expect(featureMatches(FEATURES[1]!, "one at a time")).toBe(true);
    expect(featureMatches(FEATURES[2]!, "notes.md")).toBe(true);
    expect(featureMatches(FEATURES[0]!, "merge")).toBe(false);
    expect(featureMatches(FEATURES[0]!, "  ")).toBe(true);
  });
});

describe("FeatureList", () => {
  it("GivenFeatureDocs_WhenFiltered_ThenOnlyMatchingRowsAndAMalformedDocIsMarked", async () => {
    render(
      <FeatureList
        id="t.features"
        features={FEATURES}
        fileHref={(p) => `https://github.com/o/r/blob/main/${p}`}
      />,
    );
    const list = screen.getByRole("list", { name: "Features" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(3);
    expect(within(list).getByRole("link", { name: "notes.md" })).toBeTruthy();
    expect(screen.getByText("Not in the expected format")).toBeTruthy();
    expect(list.textContent).toContain("How it works: Merges clean PRs one at a time.");
    expect(list.textContent).toContain("How to use: Open it.");

    await userEvent.type(screen.getByRole("searchbox", { name: "Filter features" }), "merges");
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    expect(within(list).getByRole("link", { name: "Merge queue" })).toBeTruthy();

    await userEvent.clear(screen.getByRole("searchbox", { name: "Filter features" }));
    await userEvent.type(screen.getByRole("searchbox", { name: "Filter features" }), "zzz");
    expect(screen.getByText('No feature mentions "zzz".')).toBeTruthy();
  });
});

describe("GlossaryList", () => {
  it("GivenGroups_WhenRendered_ThenEachTitleAndItsTermsInOrderAndAnIntroOnlyWhereThereAreNoTerms", () => {
    const { container } = render(
      <GlossaryList
        id="t.glossary"
        groups={[
          {
            title: "Planning",
            intro: "Notes for maintainers.",
            path: "g/planning/",
            terms: [{ term: "Ticket", meaning: "One unit of work.", path: "g/planning/ticket.md" }],
          },
          {
            title: "Merging",
            intro: "",
            path: "g/merging/",
            terms: [
              { term: "Gate", meaning: "The check before a merge.", path: "g/merging/gate.md" },
            ],
          },
          {
            title: "Naming",
            intro: "Write each reference as ID: title.",
            path: "g/naming/",
            terms: [],
          },
        ]}
      />,
    );
    expect(screen.getAllByRole("heading", { level: 4 }).map((h) => h.textContent)).toEqual([
      "Planning",
      "Merging",
      "Naming",
    ]);
    expect([...container.querySelectorAll("dt")].map((d) => d.textContent)).toEqual([
      "Ticket",
      "Gate",
    ]);
    expect(container.textContent).toContain("One unit of work.");
    expect(container.textContent).not.toContain("Notes for maintainers.");
    expect(container.textContent).toContain("Write each reference as ID: title.");
  });
});
