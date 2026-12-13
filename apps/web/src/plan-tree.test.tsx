import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { PAGE_LOAD, renderApp } from "@/test/harness";

/** AI-621: the roadmap's Plan tree: the current milestone opens, an epic expands to its tickets. */
describe("Plan tree (AI-621)", () => {
  async function seeded() {
    const harness = renderApp();
    const { tracker, milestones } = harness;
    await tracker.createProject({ name: "AI", key: "AI" });
    await milestones.create({
      id: "m1",
      projectId: "ai",
      name: "M1",
      outcome: "The tree shows",
      order: 1,
      status: "approved",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    });
    const epic = await tracker.createTicket("ai", { title: "Tree epic", type: "epic" }, "andy");
    await tracker.updateTicket("ai", epic.id, { fields: { milestoneId: "m1" } }, "andy");
    const empty = await tracker.createTicket("ai", { title: "Empty epic", type: "epic" }, "andy");
    await tracker.updateTicket("ai", empty.id, { fields: { milestoneId: "m1" } }, "andy");
    const ticket = await tracker.createTicket(
      "ai",
      { title: "Tree ticket", parentId: epic.id },
      "andy",
    );
    return { harness, epic, empty, ticket };
  }

  it("GivenTheCurrentMilestone_WhenTheRoadmapOpens_ThenItsEpicsShow_AndAnEpicExpandsToItsTickets", async () => {
    const { harness, epic, empty, ticket } = await seeded();

    await harness.router.navigate({ href: "/p/ai/board/plan" });
    const tree = await screen.findByRole("tree", { name: "Epics" }, PAGE_LOAD);
    expect(within(tree).queryByText("Tree ticket")).toBeNull();
    expect(within(tree).queryByRole("button", { name: `Expand ${empty.key}` })).toBeNull();

    await harness.user.click(within(tree).getByRole("button", { name: `Expand ${epic.key}` }));

    const link = await within(tree).findByRole("link", { name: `${ticket.key}: Tree ticket` });
    expect(link.getAttribute("href")).toBe(`/p/ai/t/${ticket.key}`);
    await waitFor(() =>
      expect(
        document.querySelector(`[data-tree-ticket="${ticket.key}"] [data-tree-step]`)?.textContent,
      ).toMatch(/^Refine/),
    );
    expect(screen.getByRole("button", { name: "Status of M1: Approved" })).toBeTruthy();
  });

  it("GivenALinkToAnEpic_WhenTheRoadmapOpens_ThenThePaneShowsItsBreakdown_AndClosingClearsTheLink", async () => {
    const { harness, empty } = await seeded();

    await harness.router.navigate({ href: `/p/ai/roadmap?sel=${empty.key}` });
    const pane = await screen.findByRole(
      "complementary",
      { name: `Next decision: ${empty.key}: Empty epic` },
      PAGE_LOAD,
    );
    expect(
      await within(pane).findByRole("button", { name: "Draft tickets" }, PAGE_LOAD),
    ).toBeTruthy();

    await harness.user.click(within(pane).getByRole("button", { name: "Close the decision pane" }));
    await waitFor(() => expect(harness.router.state.location.search).toEqual({}));
    expect(screen.queryByRole("complementary", { name: /^Next decision/ })).toBeNull();
  });

  it("GivenAnEpicWithTickets_WhenItsPaneOpens_ThenItListsThemAsLinkedRows_AndAnEmptyEpicListsNone", async () => {
    const { harness, epic, empty, ticket } = await seeded();

    // AI-637: the pane lists the epic's tickets as the shared rows, each linking to its ticket.
    await harness.router.navigate({ href: `/p/ai/roadmap?sel=${epic.key}` });
    const pane = await screen.findByRole(
      "complementary",
      { name: `Next decision: ${epic.key}: Tree epic` },
      PAGE_LOAD,
    );
    const region = await within(pane).findByRole("region", { name: `Tickets of ${epic.key}` });
    const rows = await within(region).findByRole("list", { name: "Tickets of this epic" });
    const link = within(rows).getByRole("link", { name: `${ticket.key}: Tree ticket` });
    expect(link.getAttribute("href")).toBe(`/p/ai/t/${ticket.key}`);

    await harness.router.navigate({ href: `/p/ai/roadmap?sel=${empty.key}` });
    const emptyPane = await screen.findByRole(
      "complementary",
      { name: `Next decision: ${empty.key}: Empty epic` },
      PAGE_LOAD,
    );
    await within(emptyPane).findByRole("button", { name: "Draft tickets" }, PAGE_LOAD);
    expect(within(emptyPane).queryByRole("region", { name: `Tickets of ${empty.key}` })).toBeNull();
    expect(within(emptyPane).queryByRole("heading", { name: "Tickets" })).toBeNull();
  });

  it("GivenTheTree_WhenAndyPicksAnEpicOrAMilestone_ThenThePaneFollowsAndTheUrlSaysWhich", async () => {
    const { harness, epic } = await seeded();

    await harness.router.navigate({ href: "/p/ai/board/plan" });
    const tree = await screen.findByRole("tree", { name: "Epics" }, PAGE_LOAD);
    await harness.user.click(
      within(tree).getByRole("button", { name: new RegExp(`^(Decide|Details) for ${epic.key}$`) }),
    );
    await waitFor(() => expect(harness.router.state.location.search).toEqual({ sel: epic.key }));
    expect(
      await screen.findByRole("complementary", { name: `Next decision: ${epic.key}: Tree epic` }),
    ).toBeTruthy();

    await harness.user.click(screen.getByRole("button", { name: /^M1/ }));
    await waitFor(() => expect(harness.router.state.location.search).toEqual({ sel: "m:m1" }));
    expect(await screen.findByRole("complementary", { name: "Next decision: M1" })).toBeTruthy();
  });

  it("GivenAnUnknownSelection_WhenTheRoadmapOpens_ThenThePaneSaysNothingMatches", async () => {
    const { harness } = await seeded();

    await harness.router.navigate({ href: "/p/ai/board/plan?sel=m:nope" });
    const pane = await screen.findByRole(
      "complementary",
      { name: "Next decision: Not found" },
      PAGE_LOAD,
    );
    expect(within(pane).getByText(/Nothing on this roadmap matches the link/)).toBeTruthy();
  });

  it("GivenAnEpicAtTheTicketCap_WhenExpanded_ThenTheTreeSaysTheListIsCut", async () => {
    const { harness, empty } = await seeded();
    for (let i = 0; i < 50; i++) {
      await harness.tracker.createTicket("ai", { title: `Cap ${i}`, parentId: empty.id }, "andy");
    }

    await harness.router.navigate({ href: "/p/ai/board/plan" });
    const tree = await screen.findByRole("tree", { name: "Epics" }, PAGE_LOAD);
    await harness.user.click(
      await within(tree).findByRole("button", { name: `Expand ${empty.key}` }, PAGE_LOAD),
    );

    const cut = await waitFor(() => document.querySelector<HTMLElement>("[data-tree-truncated]")!);
    expect(cut.textContent).toContain("The roadmap lists at most 50; there may be more");
    expect(within(cut).getByRole("link").getAttribute("href")).toBe(`/p/ai/t/${empty.key}`);
  });
});
