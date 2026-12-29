import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { needsYouDecisions, type DecisionRow } from "@andy/domain";
import { groupSectionId, InboxDecisions } from "./InboxDecisions";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, to, hash, ...rest }: { children: string; to: string; hash?: string }) => (
    <a href={hash ? `${to}#${hash}` : to} {...rest}>
      {children}
    </a>
  ),
}));

const row = (id: string, over: Partial<DecisionRow> = {}): DecisionRow => ({
  id,
  projectId: "ai",
  ticketId: id,
  label: id.toUpperCase(),
  title: `Title ${id}`,
  cluster: null,
  halting: false,
  since: "2026-12-10T00:00:00.000Z",
  group: "act",
  ...over,
});

const decisions = needsYouDecisions(
  [
    row("a", { cluster: "not_ready", group: "decide" }),
    row("b", { cluster: "not_ready", projectId: "ops", group: "decide" }),
    row("c"),
  ],
  {
    c: [
      { ticketId: "w1", projectId: "ai" },
      { ticketId: "w2", projectId: "ops" },
    ],
  },
  { config_proposals: 2 },
);

// AI-1051: the inbox opens with ranked decisions instead of count lines.
describe("InboxDecisions", () => {
  it("GivenRows_WhenShown_ThenRankedDecisionsWithWhatEachUnblocks", () => {
    render(<InboxDecisions decisions={decisions} onPick={vi.fn()} />);
    const region = screen.getByRole("region", { name: "Decisions" });
    const items = within(region).getAllByRole("listitem");
    // The row two tickets wait behind comes first.
    expect(items[0]!.textContent).toContain("C");
    expect(items[0]!.textContent).toContain("Title c");
    expect(items[0]!.textContent).toContain("unblocks 2 tickets in 2 projects");
    expect(items[1]!.textContent).toContain("2 tickets not ready to build");
    expect(items[1]!.textContent).toContain("in 2 projects");
  });

  it("GivenADoAllGroup_WhenApplyRecommendedIsPressed_ThenItsDoAllOpens", () => {
    const onApply = vi.fn();
    render(<InboxDecisions decisions={decisions} onApply={onApply} onPick={vi.fn()} />);
    const buttons = screen.getAllByRole("button", { name: /^Take recommended/ });
    // Only Do all groups get it: never a row that needs judgement.
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "Take recommended: Refine again for 2 tickets not ready to build",
      "Take recommended: Take recommendations for 2 config proposals",
    ]);
    fireEvent.click(buttons[0]!);
    expect(onApply).toHaveBeenCalledWith("not_ready");
  });

  it("GivenADecision_WhenOpened_ThenItListsItsRowsAndPicksOne", () => {
    const onPick = vi.fn();
    render(<InboxDecisions decisions={decisions} onPick={onPick} />);
    const open = screen.getByRole("button", { name: "Open 2 tickets not ready to build" });
    expect(open.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(open);
    const rows = screen.getByRole("list", { name: "Rows of 2 tickets not ready to build" });
    expect(
      within(rows)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["A Title a", "B Title b"]);
    fireEvent.click(within(rows).getByRole("button", { name: "B Title b" }));
    expect(onPick).toHaveBeenCalledWith("b");
  });

  it("GivenAClusterWithoutListedRows_WhenOpened_ThenItJumpsToItsGroup", () => {
    const target = document.createElement("section");
    target.id = groupSectionId("decide");
    target.scrollIntoView = vi.fn();
    document.body.appendChild(target);
    render(<InboxDecisions decisions={decisions} onPick={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Open 2 config proposals" }));
    expect(target.scrollIntoView).toHaveBeenCalled();
    target.remove();
  });

  it("GivenMoreThanTenAndABlocker_WhenShown_ThenTenTheBlockerAndALineCountingTheRest", () => {
    const many = needsYouDecisions([
      ...Array.from({ length: 12 }, (_, i) => row(`r${i}`)),
      row("halt", { halting: true, since: null, group: "critical" }),
    ]);
    render(<InboxDecisions decisions={many} onPick={vi.fn()} />);
    const region = screen.getByRole("region", { name: "Decisions" });
    expect(within(region).getAllByRole("listitem")).toHaveLength(11);
    expect(within(region).getByText("Blocking all work")).toBeTruthy();
    expect(within(region).getByText("2 more decisions in the list below.")).toBeTruthy();
  });

  it("GivenNothingWaiting_WhenShown_ThenNothing", () => {
    const { container } = render(
      <InboxDecisions decisions={needsYouDecisions([])} onPick={vi.fn()} />,
    );
    expect(container.innerHTML).toBe("");
  });

  // AI-1331: a doc edit or plan change is decided on its own page: Open goes there.
  it("GivenADecisionWithItsOwnPage_WhenShown_ThenOpenLinksToIt", () => {
    const own = needsYouDecisions([
      row("doc-edits:ai", {
        ticketId: null,
        label: "AI",
        title: "1 proposed doc edit: Goals and non-goals",
        group: "decide",
        href: "/p/ai/product#goals",
      }),
    ]);
    render(<InboxDecisions decisions={own} onPick={vi.fn()} />);
    const open = screen.getByRole("link", {
      name: "Open AI: 1 proposed doc edit: Goals and non-goals",
    });
    expect(open.getAttribute("href")).toBe("/p/ai/product#goals");
  });
});
