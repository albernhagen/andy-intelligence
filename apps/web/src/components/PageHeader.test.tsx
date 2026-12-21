import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { PageHeader } from "@/components/PageHeader";

/** AI-378: the bar atop a page: title, view controls, actions at the end. */

describe("PageHeader", () => {
  it("GivenATitleControlsAndActions_WhenRendered_ThenTheTitleIsALevelTwoHeadingAndActionsSitLast", () => {
    render(
      <PageHeader title="Roadmap" actions={<button type="button">Plan this project</button>}>
        <button type="button">Open</button>
      </PageHeader>,
    );

    const bar = screen.getByRole("banner");
    expect(within(bar).getByRole("heading", { level: 2, name: "Roadmap" })).toBeTruthy();
    const buttons = within(bar)
      .getAllByRole("button")
      .map((b) => b.textContent);
    expect(buttons).toEqual(["Open", "Plan this project"]);
    expect(within(bar).getByText("Plan this project").parentElement!.className).toContain(
      "ml-auto",
    );
  });

  it("GivenOnlyATitle_WhenRendered_ThenNoEmptyActionsBoxAndABorderBelow", () => {
    render(<PageHeader title="Work" />);

    const bar = screen.getByRole("banner");
    expect(bar.children).toHaveLength(1);
    expect(bar.className).toContain("border-b");
    expect(bar.className).not.toMatch(/#[0-9a-f]{3,8}|dark:/);
  });

  it("GivenABreadcrumb_WhenRendered_ThenItIsANavBeforeTheTitle", () => {
    render(<PageHeader breadcrumb={<a href="/p/ai">Board ›</a>} title="Refine" />);

    const bar = screen.getByRole("banner");
    const nav = within(bar).getByRole("navigation", { name: "Breadcrumb" });
    expect(within(nav).getByRole("link", { name: "Board ›" })).toBeTruthy();
    const heading = within(bar).getByRole("heading", { level: 2, name: "Refine" });
    expect(nav.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("GivenTabsAndAToolbar_WhenRendered_ThenTabsFollowTheTitleAndTheToolbarIsARowBelow", () => {
    render(
      <PageHeader
        title="Board"
        tabs={<nav aria-label="Board views">Stages</nav>}
        actions={<span>Building</span>}
        toolbar={<button type="button">Shape an idea</button>}
      />,
    );

    const bar = screen.getByRole("banner");
    const heading = within(bar).getByRole("heading", { level: 2, name: "Board" });
    // AI-975: the tabs come straight after the title, in the same row, on every view.
    expect(heading.nextElementSibling).toBe(
      within(bar).getByRole("navigation", { name: "Board views" }),
    );
    const toolbar = within(bar).getByRole("button", { name: "Shape an idea" }).parentElement!;
    expect(toolbar.dataset.slot).toBe("page-toolbar");
    expect(heading.parentElement!.nextElementSibling).toBe(toolbar);
    expect(toolbar.className).toContain("w-full");
  });

  it("GivenTabsWithoutAToolbar_WhenRendered_ThenTitleThenTabsInTheSameNoWrapRow", () => {
    render(<PageHeader title="Insights" tabs={<nav aria-label="Insights views">State</nav>} />);

    // The same one-row wrapper as with a toolbar, so the tabs never wrap on a phone.
    const bar = screen.getByRole("banner");
    expect(bar.children).toHaveLength(1);
    const row = bar.children[0]!;
    expect(row.className).toContain("max-sm:flex-nowrap");
    expect(row.children[1]!.getAttribute("aria-label")).toBe("Insights views");
    expect(bar.querySelector('[data-slot="page-toolbar"]')).toBeNull();
  });
});
