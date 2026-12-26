import { afterEach, describe, expect, it, vi } from "vitest";
import { render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { DROP_ANIMATION, useDropAnimation } from "@/components/DragPreview";
import { deniedHold } from "@andy/domain";
import { Markers, MOVE_TRANSITION } from "@/components/board/BoardCard";
import { WorkViewMenu } from "@/components/board/WorkViewChips";
import { BoardSkeleton, KeyHints } from "@/components/board/BoardChrome";
import { PAGE_LOAD, renderApp } from "@/test/harness";
import { emulateWidth } from "@/test/phone";

/** AI-374: Board and cards on the new design (direction A, ADR-0151). Behaviour: board.test.tsx. */

async function boardWith(titles: string[]) {
  const harness = renderApp();
  await harness.tracker.createProject({ name: "AI", key: "AI" });
  for (const title of titles) await harness.service.create("ai", { title }, "andy");
  await harness.router.navigate({ to: "/p/ai" });
  await screen.findByRole("region", { name: "Ideas" }, PAGE_LOAD);
  return harness;
}

describe("board on direction A", () => {
  it("GivenTheBoard_WhenItShows_ThenGroupByEpicAndShowCancelledAreSwitchesThatToggle", async () => {
    const harness = await boardWith(["One"]);

    for (const name of ["Group by epic", "Show cancelled and archived"]) {
      const toggle = screen.getByRole("switch", { name });
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      await harness.user.click(toggle);
      expect(toggle.getAttribute("aria-checked")).toBe("true");
    }
    // Only Ideas cards carry checkboxes (AI-999), to pick several.
    expect(screen.queryByRole("checkbox", { name: /Group by epic|Show cancelled/ })).toBeNull();
  });

  it("GivenTheBoardIsLoading_WhenItRenders_ThenLaneShapedSkeletonsShowInsteadOfASpinner", () => {
    render(<BoardSkeleton />);

    const status = screen.getByRole("status", { name: "Loading the board" });
    expect(status.querySelectorAll('[data-slot="lane-skeleton"]')).toHaveLength(4);
    expect(status.querySelectorAll('[data-slot="skeleton"]').length).toBeGreaterThan(4);
  });

  it("GivenAnEmptyUpNext_WhenTheBoardShows_ThenItSaysWhatADropThereDoes", async () => {
    await boardWith(["One"]);

    const upNext = screen.getByRole("region", { name: "Up next" });
    expect(within(upNext).getByText("Drag a ticket here to start refine.")).toBeTruthy();
  });

  it("GivenTheBoard_WhenItShows_ThenTheKeyHintsNameOnlyKeysThatWork", () => {
    render(<KeyHints />);

    expect(screen.getByLabelText("Board keys").textContent).toBe(
      "JK card ·↵ open ·Space pick up, arrows move,Space drop ·Esc cancel",
    );
  });

  it("GivenTheReadyFilters_WhenOpened_ThenEachShowsEveryOptionWithAnyFirst", async () => {
    const harness = await boardWith(["One"]);

    await harness.user.click(screen.getByRole("button", { name: "Filter" }));

    const options = (name: string) =>
      within(screen.getByRole("group", { name }))
        .getAllByRole("button")
        .map((b) => b.textContent);
    expect(options("Size")).toEqual(["Any size", "S", "M", "L"]); // AI-640: the board-wide size filter
    expect(options("Risk")).toEqual(["Any", "low", "medium", "high"]);
    expect(options("Confidence")).toEqual(["Any", "high", "medium", "low"]);
    expect(screen.queryByRole("combobox", { name: "Size" })).toBeNull();
  });

  it("GivenThePhoneViewMenu_WhenAScreenReaderReachesIt_ThenItHearsTheCurrentViewAndCount", () => {
    render(
      <WorkViewMenu
        view="agents"
        counts={{
          "needs-me": 1,
          "can-pick": 0,
          new: 0,
          mine: 0,
          agents: 9,
          blocked: 1,
          "in-review": 2,
        }}
        needsYou={{ tickets: 1, stale: 0, toPickWorker: 0 }}
        total={11}
        onChange={() => {}}
      />,
    );

    expect(screen.getByRole("combobox", { name: "View Agents 9" })).toBeTruthy();
  });

  it("GivenACardBeingDragged_WhenOthersMakeRoom_ThenTheyMoveInTheBaseDurationWithStandardEasing", () => {
    expect(MOVE_TRANSITION).toEqual({ duration: 150, easing: "cubic-bezier(0.2, 0, 0, 1)" });
  });
});

/** AI-396: the dragged copy settles into place on drop, unless motion is reduced. */
describe("drag preview drop animation", () => {
  function emulate({ reduced, animate }: { reduced: boolean; animate: boolean }) {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: reduced && query === "(prefers-reduced-motion: reduce)",
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    if (animate)
      Object.defineProperty(Element.prototype, "animate", {
        value: () => ({}),
        configurable: true,
      });
  }
  afterEach(() => {
    vi.unstubAllGlobals();
    delete (Element.prototype as Partial<Element>).animate;
  });

  it("GivenABrowserThatAnimates_WhenACardIsDropped_ThenTheCopySettlesInTheBaseDuration", () => {
    emulate({ reduced: false, animate: true });

    expect(renderHook(() => useDropAnimation()).result.current).toBe(DROP_ANIMATION);
    expect(DROP_ANIMATION).toEqual({ duration: 150, easing: "cubic-bezier(0.2, 0, 0, 1)" });
  });

  it("GivenReducedMotion_WhenACardIsDropped_ThenTheCopyGoesWithoutAnimating", () => {
    emulate({ reduced: true, animate: true });

    expect(renderHook(() => useDropAnimation()).result.current).toBeNull();
  });
});

describe("card markers keep a word beside their colour (design-status-markers.md)", () => {
  it("GivenEveryMarker_WhenTheCardShows_ThenEachBadgeHasAWord", async () => {
    const harness = renderApp();
    await harness.tracker.createProject({ name: "AI", key: "AI" });
    const ticket = await harness.service.create("ai", { title: "Scored" }, "andy");

    render(
      <Markers
        ticket={{ ...ticket, size: "M", risk: "high", confidence: "low" }}
        openQuestions={2}
        needsAttention
        run="Refining · 3 min"
        pullRequest={{ number: 12, url: "https://github.com/a/b/pull/12", state: "open" }}
        blockers={[{ key: "AI-3" }]}
        archived
        sentBack="Needs a clearer scope"
        worker="me"
        stage="in_progress"
        type="feature"
      />,
    );

    for (const word of [
      "2 questions",
      "Refining · 3 min",
      "PR #12 · open",
      "Blocked by AI-3",
      "Archived",
      "Sent back",
      "Mine",
    ])
      expect(screen.getByText(word)).toBeTruthy();
    const badges = document.querySelectorAll("span.rounded-md");
    expect(badges.length).toBeGreaterThanOrEqual(10);
    for (const badge of badges) expect(badge.textContent?.trim()).not.toBe("");
  });

  it("GivenAReadyTicketTouchingAPathABuildCantEdit_WhenItsCardShows_ThenItSaysItCantAutoBuildYet", async () => {
    // AI-1253: such a ticket waits as the agent's, unflagged, so its card says why.
    const harness = renderApp();
    await harness.tracker.createProject({ name: "AI", key: "AI" });
    const made = await harness.service.create("ai", { title: "CI" }, "andy");
    const ticket = {
      ...made,
      stage: "ready" as const,
      touches: [".github/workflows/ci.yml", "README.md"],
    };
    const props = {
      openQuestions: 0,
      needsAttention: false,
      run: null,
      pullRequest: null,
      blockers: [],
      archived: false,
      sentBack: null,
      stage: "ready" as const,
      type: "feature" as const,
    };
    const { unmount } = render(
      <Markers ticket={ticket} worker="agent" deniedHold={deniedHold(ticket, null)} {...props} />,
    );
    const badge = screen.getByText("Can't auto-build yet");
    expect(badge.getAttribute("title")).toContain(".github/workflows/ci.yml");
    unmount();
    // Its epic's pick of the agent builds it, so there's nothing to say.
    expect(deniedHold(ticket, { overrides: { assignee: "agent" } })).toBeNull();
    const plain = { ...ticket, touches: ["README.md"] };
    render(
      <Markers ticket={plain} worker="agent" deniedHold={deniedHold(plain, null)} {...props} />,
    );
    expect(screen.queryByText("Can't auto-build yet")).toBeNull();
  });

  it("GivenBacklogCards_WhenTheyShow_ThenEachSaysRefinedOrNotAndCanPickOpensIdeas", async () => {
    // AI-986: Andy sees which Backlog work refine has finished and which ideas he can move now.
    const harness = renderApp();
    await harness.tracker.createProject({ name: "AI", key: "AI" });
    await harness.service.create("ai", { title: "Raw idea" }, "andy");
    const done = await harness.service.create("ai", { title: "Refined one" }, "andy");
    await harness.tracker.updateTicket("ai", done.id, { fields: { dorStatus: "met" } }, "andy");
    await harness.router.navigate({ to: "/p/ai" });
    await screen.findByText("Raw idea", undefined, PAGE_LOAD);

    const raw = document.querySelector<HTMLElement>('[data-ticket="AI-1"]')!;
    const refined = document.querySelector<HTMLElement>('[data-ticket="AI-2"]')!;
    expect(within(raw).getByText("Not refined")).toBeTruthy();
    expect(within(refined).getByText("Refined")).toBeTruthy();
    // Both were created just now, so both carry New and the New chip counts them.
    expect(within(raw).getByText("New")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^New 2/ })).toBeTruthy();

    // AI-1081: Board → Ideas replaced the Can pick chip; an old link opens Ideas.
    expect(screen.queryByRole("button", { name: /Can pick/ })).toBeNull();
    await harness.router.navigate({ to: "/p/ai", search: { view: "can-pick" } });
    await waitFor(() => expect(harness.router.state.location.pathname).toBe("/p/ai/board/ideas"));
  });

  it("GivenATypedTicket_WhenItsCardShows_ThenTheTypeHasAnIconAndItsName", async () => {
    const harness = renderApp();
    await harness.tracker.createProject({ name: "AI", key: "AI" });
    await harness.service.create("ai", { title: "A bug", type: "bug" }, "andy");
    await harness.router.navigate({ to: "/p/ai" });
    await screen.findByText("A bug", undefined, PAGE_LOAD);

    const card = document.querySelector<HTMLElement>('[data-ticket="AI-1"]')!;
    expect(card.querySelector('[title="Bug"] svg')).not.toBeNull();
    expect(within(card).getAllByText("Bug").length).toBeGreaterThan(0);
  });
});

/** AI-975: the view tabs sit straight after the title on every Board view; filters on a row below. */
describe("board header", () => {
  afterEach(() => vi.unstubAllGlobals());

  const header = () => screen.getByRole("heading", { level: 2, name: "Board" }).closest("header")!;
  const toolbar = () => header().querySelector<HTMLElement>('[data-slot="page-toolbar"]');

  it("GivenTheDesktopBoard_WhenItShows_ThenTabsFollowTheTitleAndFiltersSitOnTheRowBelow", async () => {
    await boardWith(["One"]);

    const heading = screen.getByRole("heading", { level: 2, name: "Board" });
    expect(heading.nextElementSibling).toBe(
      screen.getByRole("navigation", { name: "Board views" }),
    );
    const row = within(toolbar()!);
    expect(row.getByRole("searchbox", { name: "Filter tickets" })).toBeTruthy();
    expect(row.getByRole("switch", { name: "Group by epic" })).toBeTruthy();
    // AI-779: Shape an idea is gone; Plan this change on Product is the way in.
    expect(row.queryByRole("button", { name: "Shape an idea" })).toBeNull();
    expect(within(heading.parentElement!).queryByRole("searchbox")).toBeNull();
  });

  it("GivenThePhoneBoard_WhenOptionsIsTapped_ThenTheFiltersOpenOnTheRowBelowTheTabs", async () => {
    emulateWidth(true);
    const harness = renderApp();
    await harness.tracker.createProject({ name: "AI", key: "AI" });
    await harness.service.create("ai", { title: "One" }, "andy");
    await harness.router.navigate({ to: "/p/ai" });
    await screen.findByRole("button", { name: "Options" }, PAGE_LOAD);

    // Tabs, View and Options share the title row; with Options closed there is no filter row.
    const titleRow = screen.getByRole("heading", { level: 2, name: "Board" }).parentElement!;
    expect(within(titleRow).getByRole("navigation", { name: "Board views" })).toBeTruthy();
    const options = within(titleRow).getByRole("button", { name: "Options" });
    expect(toolbar()).toBeNull();
    expect(screen.queryByRole("searchbox", { name: "Filter tickets" })).toBeNull();

    await harness.user.click(options);
    expect(within(toolbar()!).getByRole("searchbox", { name: "Filter tickets" })).toBeTruthy();
    expect(within(toolbar()!).getByRole("switch", { name: "Group by epic" })).toBeTruthy();
  });
});
