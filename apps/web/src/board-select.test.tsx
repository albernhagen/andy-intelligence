import { afterEach, describe, expect, it } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "@/test/harness";
import { Toaster, resetToasts } from "@/components/ui/toast";

// AI-999: pick several Ideas on the board and move them to Up next together.
afterEach(() => resetToasts());

async function boardWithIdeas(titles: string[]) {
  const harness = renderApp();
  await harness.tracker.createProject({ name: "AI", key: "AI" });
  const up = await harness.service.create("ai", { title: "Already up" }, "andy", { upNext: true });
  const ideas = [];
  for (const title of titles) ideas.push(await harness.service.create("ai", { title }, "andy"));
  await harness.router.navigate({ to: "/p/ai" });
  const backlog = await screen.findByRole("region", { name: "Backlog" });
  await within(backlog).findByText(ideas[0]!.key);
  return { harness, up, ideas, backlog };
}

const card = (key: string) => document.querySelector<HTMLElement>(`[data-ticket="${key}"]`)!;

describe("Board: move several Ideas to Up next (AI-999)", () => {
  it("GivenThreeIdeas_WhenTwoArePickedAndMoved_ThenBothEnterUpNextInPickedOrderAndAToastSaysSo", async () => {
    const { harness, ideas, up } = await boardWithIdeas(["One", "Two", "Three"]);
    render(<Toaster />);
    const { user } = harness;
    // Only Ideas cards can be picked.
    expect(screen.queryByRole("checkbox", { name: `Select ${up.key}` })).toBeNull();

    await user.click(screen.getByRole("checkbox", { name: `Select ${ideas[2]!.key}` }));
    const bar = await screen.findByRole("toolbar", { name: "Selected ideas" });
    expect(within(bar).getByText("1 selected")).toBeTruthy();
    // Selecting is on: a click on a card picks it instead of opening it.
    await user.click(card(ideas[0]!.key));
    expect(within(bar).getByText("2 selected")).toBeTruthy();
    expect(card(ideas[0]!.key).dataset.selected).toBe("true");
    expect(harness.router.state.location.pathname).toBe("/p/ai");

    await user.click(within(bar).getByRole("button", { name: /Move to Up next/ }));
    await screen.findByText("Moved 2 ideas to Up next");
    await waitFor(() =>
      expect(screen.queryByRole("toolbar", { name: "Selected ideas" })).toBeNull(),
    );
    const backlog = await harness.tracker.listTickets("ai", { stage: "backlog" });
    const upNext = backlog
      .filter((t) => t.upNextRank !== null)
      .sort((a, b) => (a.upNextRank! < b.upNextRank! ? -1 : 1))
      .map((t) => t.key);
    expect(upNext).toEqual([up.key, ideas[2]!.key, ideas[0]!.key]);
  });

  it("GivenOnePicked_WhenShiftClickingAnother_ThenTheRangeBetweenJoins", async () => {
    const { harness, ideas } = await boardWithIdeas(["One", "Two", "Three", "Four"]);
    const { user } = harness;
    await user.click(screen.getByRole("checkbox", { name: `Select ${ideas[0]!.key}` }));
    await user.keyboard("{Shift>}");
    await user.click(card(ideas[2]!.key));
    await user.keyboard("{/Shift}");
    const bar = screen.getByRole("toolbar", { name: "Selected ideas" });
    expect(within(bar).getByText("3 selected")).toBeTruthy();
    expect(card(ideas[3]!.key).dataset.selected).toBeUndefined();
  });

  it("GivenNothingPicked_WhenSelectThenSelectAllThenEsc_ThenAllArePickedThenCleared", async () => {
    const { harness, backlog } = await boardWithIdeas(["One", "Two"]);
    const { user } = harness;
    await user.click(within(backlog).getByRole("button", { name: "Select" }));
    expect(within(screen.getByRole("toolbar")).getByText("0 selected")).toBeTruthy();
    await user.click(within(backlog).getByRole("button", { name: "Select all" }));
    expect(within(screen.getByRole("toolbar")).getByText("2 selected")).toBeTruthy();
    expect(within(backlog).queryByRole("button", { name: "Select all" })).toBeNull();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("toolbar", { name: "Selected ideas" })).toBeNull();
  });

  it("GivenAFocusedIdeasCard_WhenXIsPressed_ThenItIsPickedAndXAgainUnpicks", async () => {
    const { harness, ideas } = await boardWithIdeas(["One"]);
    const { user } = harness;
    card(ideas[0]!.key).focus();
    await user.keyboard("x");
    expect(within(screen.getByRole("toolbar")).getByText("1 selected")).toBeTruthy();
    await user.keyboard("x");
    expect(screen.queryByRole("toolbar", { name: "Selected ideas" })).toBeNull();
  });

  it("GivenNotSelecting_WhenACardIsClicked_ThenItOpensAsBefore", async () => {
    const { harness, ideas } = await boardWithIdeas(["One"]);
    await harness.user.click(card(ideas[0]!.key));
    await waitFor(() =>
      expect(harness.router.state.location.pathname).toBe(`/p/ai/t/${ideas[0]!.key}`),
    );
  });
});
