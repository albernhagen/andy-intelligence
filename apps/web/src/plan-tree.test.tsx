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

    await harness.router.navigate({ href: "/p/ai/roadmap" });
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
});
