import { describe, expect, it } from "vitest";
import { screen, within } from "@testing-library/react";
import { PAGE_LOAD, renderApp } from "@/test/harness";
import { stubResizeObserver } from "@/test/resize-observer";

stubResizeObserver();

/** AI-1250: the tolerance limits review on Insights, against the in-process API and store. */

describe("Tolerance limits review", () => {
  it("GivenAQuietProject_WhenAllProjectsInsightsOpens_ThenEachLimitShowsItsDataAndNoChangeIsOffered", async () => {
    const h = renderApp("/all/insights/metrics");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    await h.queryClient.invalidateQueries();
    const panel = await screen.findByRole("region", { name: "Tolerance limits review" }, PAGE_LOAD);
    const row = (label: string) => within(panel).getByText(label).closest("li")!;
    // Nothing merged: no share to review, so it says how much data it has and needs.
    expect(
      within(row("Agent PRs merged with no hand commit")).getByText(
        /Not enough data: 0 of the 8 project-weeks/,
      ),
    ).toBeTruthy();
    expect(
      within(row("Agent PRs merged with no hand commit")).getByText("Limit at least 60%"),
    ).toBeTruthy();
    expect(within(row("Reverts of agent PRs")).getByText("Keep")).toBeTruthy();
    expect(
      within(row("Reverts of agent PRs")).getByText(/12 project-weeks with a value/),
    ).toBeTruthy();
    expect(within(panel).queryByRole("button", { name: "Accept" })).toBeNull();
  });

  it("GivenOneProject_WhenItsInsightsOpens_ThenTheReviewIsNotShown", async () => {
    const h = renderApp("/p/ai/insights/metrics");
    await h.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
    await h.queryClient.invalidateQueries();
    await screen.findAllByText(/Insights/, {}, PAGE_LOAD);
    expect(screen.queryByRole("region", { name: "Tolerance limits review" })).toBeNull();
  });
});
