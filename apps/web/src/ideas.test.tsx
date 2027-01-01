import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import { PAGE_LOAD, renderApp } from "@/test/harness";
import { Toaster, resetToasts } from "@/components/ui/toast";

// AI-1081: Board → Ideas, every idea in one list to work through and choose what goes next.
beforeEach(() => localStorage.clear());
afterEach(() => resetToasts());

async function ideasView(titles: string[]) {
  const harness = renderApp();
  await harness.tracker.createProject({ name: "AI", key: "AI" });
  const up = await harness.service.create("ai", { title: "Already up" }, "andy", { upNext: true });
  const ideas = [];
  for (const title of titles)
    ideas.push(await harness.service.create("ai", { title, body: `Why ${title}` }, "andy"));
  render(<Toaster />);
  await harness.router.navigate({ to: "/p/ai/board/ideas" });
  await screen.findByRole("list", { name: "Ideas" }, PAGE_LOAD);
  return { harness, up, ideas };
}

const row = (key: string) => screen.getByRole("listitem", { name: new RegExp(`^${key}:`) });
const ticketIn = async (harness: Awaited<ReturnType<typeof ideasView>>["harness"], key: string) =>
  (await harness.tracker.listTickets("ai", {})).find((t) => t.key === key)!;

describe("Board → Ideas (AI-1081)", () => {
  it("GivenIdeasAndAnUpNextTicket_WhenIdeasOpens_ThenOnlyIdeasListWithTheirGistNewestFirst", async () => {
    const { up, ideas } = await ideasView(["One", "Two"]);
    const list = screen.getByRole("list", { name: "Ideas" });
    expect(within(list).queryByText("Already up")).toBeNull();
    expect(within(row(ideas[0]!.key)).getByText("Why One")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Ideas" }).getAttribute("aria-current")).toBe("page");
    expect(up.key).toBe("AI-1");
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
  });

  it("GivenIdeas_WhenIdeasOpens_ThenNoRecommendationsShow", async () => {
    await ideasView(["One"]);
    expect(screen.queryByRole("region", { name: "Ideas review" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Review ideas|recommendation/ })).toBeNull();
    expect(screen.queryByText(/Recommended:/)).toBeNull();
  });

  it("GivenAFocusedIdea_WhenUIsPressed_ThenItMovesToUpNext", async () => {
    const { harness, ideas } = await ideasView(["One"]);
    row(ideas[0]!.key).focus();
    await harness.user.keyboard("u");
    await screen.findByText("Moved 1 idea to Up next");
    expect((await ticketIn(harness, ideas[0]!.key)).upNextRank).not.toBeNull();
  });

  it("GivenAnIdea_WhenUpNextIsPressed_ThenItMovesToUpNextAndLeavesTheList", async () => {
    const { harness, ideas } = await ideasView(["One", "Two"]);
    await harness.user.click(within(row(ideas[0]!.key)).getByRole("button", { name: /Up next/ }));
    await screen.findByText("Moved 1 idea to Up next");
    expect((await ticketIn(harness, ideas[0]!.key)).upNextRank).not.toBeNull();
    await waitFor(() => expect(screen.queryByText("Why One")).toBeNull());
  });

  it("GivenAFocusedIdea_WhenDIsPressedThenUndo_ThenItIsCancelledAndBackInIdeas", async () => {
    const { harness, ideas } = await ideasView(["One", "Two"]);
    row(ideas[1]!.key).focus();
    await harness.user.keyboard("d");
    await screen.findByText(`Dropped ${ideas[1]!.key}`);
    await waitFor(async () =>
      expect((await ticketIn(harness, ideas[1]!.key)).stage).toBe("cancelled"),
    );
    // Focus moved on to the next row, so `d` again would act on it.
    expect(document.activeElement).toBe(row(ideas[0]!.key));

    // Radix keeps the toast viewport at `pointer-events: none` until it has registered the toast,
    // one render after the title shows; wait for that, then click.
    const undo = screen.getByRole("button", { name: "Undo" });
    // Same check user-event runs: the nearest ancestor that sets `pointer-events` decides.
    const blocked = () => {
      for (let el: Element | null = undo; el; el = el.parentElement) {
        const value = getComputedStyle(el).pointerEvents;
        if (value && value !== "auto" && value !== "inherit") return value === "none";
      }
      return false;
    };
    await waitFor(() => expect(blocked()).toBe(false));
    await harness.user.click(undo);
    await waitFor(async () =>
      expect((await ticketIn(harness, ideas[1]!.key)).stage).toBe("backlog"),
    );
    await screen.findByText("Why Two");
  });

  it("GivenAnIdea_WhenKept_ThenItLeavesToReviewAndShowKeptBringsItBack", async () => {
    const { harness, ideas } = await ideasView(["One", "Two"]);
    row(ideas[0]!.key).focus();
    await harness.user.keyboard("s");
    await waitFor(() => expect(screen.queryByText("Why One")).toBeNull());
    expect(screen.getByText(/to\s+review/).textContent).toMatch(/1\s+to\s+review · 1 kept/);
    expect((await ticketIn(harness, ideas[0]!.key)).stage).toBe("backlog");

    await harness.user.click(screen.getByRole("checkbox", { name: "Show kept (1)" }));
    expect(within(row(ideas[0]!.key)).getByText("Kept")).toBeTruthy();
  });

  it("GivenTwoPicked_WhenMovedTogether_ThenBothEnterUpNext", async () => {
    const { harness, ideas } = await ideasView(["One", "Two", "Three"]);
    await harness.user.click(screen.getByRole("checkbox", { name: `Select ${ideas[0]!.key}` }));
    await harness.user.click(screen.getByRole("checkbox", { name: `Select ${ideas[2]!.key}` }));
    const bar = screen.getByRole("toolbar", { name: "Selected ideas" });
    expect(within(bar).getByText("2 selected")).toBeTruthy();
    await harness.user.click(within(bar).getByRole("button", { name: /Move to Up next/ }));
    await screen.findByText("Moved 2 ideas to Up next");
    expect((await ticketIn(harness, ideas[0]!.key)).upNextRank).not.toBeNull();
    expect((await ticketIn(harness, ideas[2]!.key)).upNextRank).not.toBeNull();
    expect((await ticketIn(harness, ideas[1]!.key)).upNextRank).toBeNull();
  });

  it("GivenAFilter_WhenTyped_ThenOnlyMatchingIdeasShow", async () => {
    const { harness, ideas } = await ideasView(["Alpha thing", "Beta thing"]);
    await harness.user.type(screen.getByRole("searchbox", { name: "Filter ideas" }), "beta");
    await waitFor(() => expect(screen.queryByText("Why Alpha thing")).toBeNull());
    expect(row(ideas[1]!.key)).toBeTruthy();
  });

  it("GivenIdeasUnderAMilestoneAndEpic_WhenTheMilestoneIsTicked_ThenAllItsIdeasMoveTogether", async () => {
    const harness = renderApp();
    const { tracker, milestones, service } = harness;
    await tracker.createProject({ name: "AI", key: "AI" });
    const at = "2026-12-01T00:00:00.000Z";
    await milestones.create({
      id: "m4",
      projectId: "ai",
      name: "M4: Epics",
      outcome: "M4 works",
      order: 4,
      status: "approved",
      createdAt: at,
      updatedAt: at,
    });
    const polish = await service.create("ai", { type: "epic", title: "Board polish" }, "andy");
    await tracker.updateTicket("ai", polish.id, { fields: { milestoneId: "m4" } }, "andy");
    const a = await service.create("ai", { title: "Group ideas", parentId: polish.id }, "andy");
    const b = await service.create("ai", { title: "Tidy cards", parentId: polish.id }, "andy");
    const loose = await service.create("ai", { title: "Loose idea" }, "andy");
    render(<Toaster />);
    await harness.router.navigate({ to: "/p/ai/board/ideas", search: { sort: "epic" } });
    await screen.findByRole("list", { name: "Ideas" }, PAGE_LOAD);

    const epicTick = await screen.findByRole("checkbox", {
      name: `Select all 2 in ${polish.key}: Board polish`,
    });
    expect(epicTick).toBeTruthy();
    await harness.user.click(screen.getByRole("checkbox", { name: "Select all 2 in M4: Epics" }));
    const bar = screen.getByRole("toolbar", { name: "Selected ideas" });
    expect(within(bar).getByText("2 selected")).toBeTruthy();
    await harness.user.click(within(bar).getByRole("button", { name: /Move to Up next/ }));
    await screen.findByText("Moved 2 ideas to Up next");
    expect((await ticketIn(harness, a.key)).upNextRank).not.toBeNull();
    expect((await ticketIn(harness, b.key)).upNextRank).not.toBeNull();
    expect((await ticketIn(harness, loose.key)).upNextRank).toBeNull();
  });

  it("GivenAStrayKeyOutsideTheList_WhenDIsPressed_ThenNothingIsDropped", async () => {
    const { harness, ideas } = await ideasView(["One"]);
    screen.getByRole("link", { name: "Ideas" }).focus();
    await harness.user.keyboard("d");
    expect((await ticketIn(harness, ideas[0]!.key)).stage).toBe("backlog");
    expect(row(ideas[0]!.key)).toBeTruthy();
  });

  it("GivenMoreThanOneBatch_WhenAllAreMovedToUpNext_ThenEveryOneMovesInParts", async () => {
    const { harness } = await ideasView(Array.from({ length: 51 }, (_, i) => `Idea ${i}`));
    await harness.router.navigate({ to: "/p/ai/board/ideas", search: { sort: "epic" } });
    await harness.user.click(
      await screen.findByRole("checkbox", { name: "Select all 51 in No milestone" }),
    );
    const bar = screen.getByRole("toolbar", { name: "Selected ideas" });
    await harness.user.click(within(bar).getByRole("button", { name: /Move to Up next/ }));
    await screen.findByText("Moved 51 ideas to Up next", undefined, PAGE_LOAD);
    const backlog = await harness.tracker.listTickets("ai", { stage: "backlog" });
    expect(backlog.filter((t) => t.upNextRank === null)).toHaveLength(0);
  });

  it("GivenMoreThanOneBatch_WhenAllAreDropped_ThenEveryOneIsCancelled", async () => {
    const { harness } = await ideasView(Array.from({ length: 51 }, (_, i) => `Idea ${i}`));
    await harness.router.navigate({ to: "/p/ai/board/ideas", search: { sort: "epic" } });
    await harness.user.click(
      await screen.findByRole("checkbox", { name: "Select all 51 in No milestone" }),
    );
    const bar = screen.getByRole("toolbar", { name: "Selected ideas" });
    await harness.user.click(within(bar).getByRole("button", { name: "Drop" }));
    await screen.findByText("Dropped 51 ideas", undefined, PAGE_LOAD);
    const cancelled = await harness.tracker.listTickets("ai", { stage: "cancelled" });
    expect(cancelled).toHaveLength(51);
  });
});
