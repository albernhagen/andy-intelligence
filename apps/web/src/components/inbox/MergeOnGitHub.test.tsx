import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MergeOnGitHub } from "./MergeOnGitHub";

const url = "https://github.com/albernhagen/andy-intelligence/pull/9";

describe("MergeOnGitHub (AI-1284)", () => {
  it("GivenAGitHubPr_WhenRendered_ThenItLinksToThePrInANewTab", () => {
    render(<MergeOnGitHub prUrl={url} number={9} />);
    const link = screen.getByRole("link", { name: "Review and merge PR #9 on GitHub" });
    expect(link.getAttribute("href")).toBe(url);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("GivenAQueuedPr_WhenRendered_ThenItSaysItsPlaceInTheQueue", () => {
    render(
      <MergeOnGitHub prUrl={url} number={9} queue={{ position: 2, note: "update from main" }} />,
    );
    expect(screen.getByRole("status").textContent).toBe(
      "In the merge queue: #2 · update from main",
    );
  });

  it("GivenALinkThatIsNotAGitHubPr_WhenRendered_ThenNothingShows", () => {
    const { container } = render(<MergeOnGitHub prUrl="https://evil.example/pull/9" number={9} />);
    expect(container.innerHTML).toBe("");
  });
});
