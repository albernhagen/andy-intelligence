import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "@/test/harness";
import { stubResizeObserver } from "@/test/resize-observer";

// Models renders Radix Switch, which needs ResizeObserver (AI-376).
stubResizeObserver();

/** AI-26: the app shell and the project picker as the global scope (ADR-0059). */

async function twoProjects(path = "/all/inbox") {
  const harness = renderApp(path);
  await harness.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  await harness.tracker.createProject({ name: "Ops", key: "OPS" });
  const ai = await harness.service.create("ai", { type: "feature", title: "Shell" }, "andy");
  await harness.service.ask("ai", ai.id, { text: "Which colour?" }, "andy");
  const ops = await harness.service.create("ops", { type: "chore", title: "Backups" }, "andy");
  await harness.service.ask("ops", ops.id, { text: "Daily?" }, "andy");
  await harness.router.invalidate();
  return harness;
}

const pathname = (h: { router: { state: { location: { pathname: string } } } }) =>
  h.router.state.location.pathname;

describe("app shell", () => {
  it("GivenTheDesktopShell_WhenItRenders_ThenTheSidebarOpensWithTheProjectPickerAlone", async () => {
    await twoProjects("/p/ai");
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const sidebar = nav.closest("aside")!;

    // AI-862: the project is named once, by the picker; no brand row above it.
    const picker = await within(sidebar).findByRole("button", { name: /AI Andy Intelligence/ });
    expect(sidebar.firstElementChild).toBe(picker);
    expect(sidebar.textContent).not.toContain("andy-intelligence");
  });

  it("GivenTheSettingsGroup_WhenItIsOpen_ThenItsLinksAreNestedUnderSentenceCaseHeadings", async () => {
    await twoProjects("/p/ops");
    const settings = await screen.findByRole("navigation", { name: "Settings" });
    const project = await within(settings).findByText("This project");
    const all = within(settings).getByText("All projects");
    // AI-862: headings in sentence case, never shouted caps; one name per link.
    expect(project.className).not.toContain("uppercase");
    expect(all.className).not.toContain("uppercase");
    const names = within(settings)
      .getAllByRole("link")
      .map((l) => l.textContent);
    expect(new Set(names).size).toBe(names.length);
  });

  it("GivenItemsInTwoProjects_WhenAProjectScreenIsOpen_ThenTheSidebarCountsEachProject", async () => {
    const harness = await twoProjects("/p/ai");
    const main = await screen.findByRole("navigation", { name: "Main" });
    expect(await within(main).findByRole("link", { name: "Inbox 1 waiting on you" })).toBeTruthy();
    // AI-630: no Projects list; the picker's items carry each project's count.
    expect(screen.queryByRole("navigation", { name: "Projects" })).toBeNull();
    await harness.user.click(screen.getByRole("button", { name: /AI Andy Intelligence/ }));
    const menu = await screen.findByRole("menu");
    const ops = within(menu).getByRole("menuitem", { name: /Ops/ });
    expect(within(ops).getByLabelText("1 waiting on you")).toBeTruthy();
    expect(pathname(harness)).toBe("/p/ai");
  });

  it("GivenItemsInTwoProjects_WhenAllProjectsIsOpen_ThenTheInboxCountsAllOfThem", async () => {
    await twoProjects("/all/board/list");
    expect(await screen.findByRole("link", { name: "Inbox 2 waiting on you" })).toBeTruthy();
  });

  it("GivenAllProjects_WhenTheInboxOpens_ThenItListsEveryProjectsQuestions", async () => {
    await twoProjects("/all/inbox");
    // AI-371: a row per ticket, each saying its question; the first one's question beside them.
    expect(await screen.findByRole("button", { name: "AI-1: Shell" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "OPS-1: Backups" }).textContent).toContain("Daily?");
    expect(screen.getByRole("listitem", { name: "Question: Which colour?" })).toBeTruthy();
  });

  it("GivenAProjectScope_WhenTheInboxOpens_ThenItListsOnlyThatProject", async () => {
    await twoProjects("/p/ops/inbox");
    expect(await screen.findByRole("listitem", { name: "Question: Daily?" })).toBeTruthy();
    expect(screen.queryByRole("listitem", { name: "Question: Which colour?" })).toBeNull();
  });

  it("GivenThePicker_WhenAndyPicksAProject_ThenTheSameScreenShowsThatProject", async () => {
    const harness = await twoProjects("/all/inbox");
    const { user } = harness;
    await user.click(await screen.findByRole("button", { name: /All projects/ }));
    const menu = await screen.findByRole("menu");
    const ops = within(menu).getByRole("menuitem", { name: /Ops/ });
    expect(within(ops).getByLabelText("1 waiting on you")).toBeTruthy();
    expect(within(menu).getByRole("menuitem", { name: /Add project/ })).toBeTruthy();

    await user.click(ops);
    await waitFor(() => expect(pathname(harness)).toBe("/p/ops/inbox"));
    expect(screen.getByRole("button", { name: /OPS Ops/ })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Board" }).getAttribute("href")).toBe("/p/ops");
  });

  it("GivenAProjectWasLastUsed_WhenAndyOpensHome_ThenItsInboxOpens", async () => {
    window.localStorage.setItem("andy.scope", "p:ops");
    const harness = await twoProjects("/");
    await waitFor(() => expect(pathname(harness)).toBe("/p/ops/inbox"));
  });

  it("GivenAProjectWasLastUsed_WhenAndyOpensBareInbox_ThenItsInboxOpensWithTheQuery", async () => {
    window.localStorage.setItem("andy.scope", "p:ops");
    const harness = await twoProjects("/inbox?item=x");
    await waitFor(() => expect(pathname(harness)).toBe("/p/ops/inbox"));
    expect(harness.router.state.location.search).toEqual({ item: "x" });
  });

  it("GivenNothingRemembered_WhenAndyOpensBareRoadmap_ThenTheAllProjectsRoadmapOpens", async () => {
    const harness = await twoProjects("/roadmap");
    await waitFor(() => expect(pathname(harness)).toBe("/all/milestones"));
  });

  it("GivenNoProjects_WhenAndyOpensThePicker_ThenItStillOffersAddProject", async () => {
    const { user } = renderApp("/all/inbox");
    await user.click(await screen.findByRole("button", { name: /All projects/ }));
    expect(await screen.findByRole("menuitem", { name: /Add project/ })).toBeTruthy();
  });

  it("GivenNothingRemembered_WhenAndyOpensHome_ThenTheAllProjectsInboxOpens", async () => {
    const harness = await twoProjects("/");
    await waitFor(() => expect(pathname(harness)).toBe("/all/inbox"));
  });

  it("GivenAProjectScreen_WhenAndyOpensSettings_ThenThePickerStillShowsThatProject", async () => {
    const harness = await twoProjects("/p/ai");
    const settings = await screen.findByRole("navigation", { name: "Settings" });
    await harness.user.click(within(settings).getByRole("link", { name: "GitHub" }));
    await waitFor(() => expect(pathname(harness)).toBe("/settings/github"));
    expect(await screen.findByRole("button", { name: /AI Andy Intelligence/ })).toBeTruthy();
  });

  it("GivenAProject_WhenTheSidebarRenders_ThenItShowsSixDestinationsInboxFirst", async () => {
    await twoProjects("/p/ai/inbox");
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const links = within(nav).getAllByRole("link");
    // AI-775, AI-1291: six links, in the order Andy uses them.
    expect(links.map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
      ["Inbox", "/p/ai/inbox"],
      ["Product", "/p/ai/product"],
      ["Architecture", "/p/ai/architecture"],
      ["Plan", "/p/ai/milestones"],
      ["Board", "/p/ai"],
      ["Insights", "/p/ai/insights"],
    ]);
    // New and Settings sit beside them.
    expect(screen.getByRole("button", { name: /^New\b/ })).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Settings" })).toBeTruthy();
  });

  it("GivenAllProjects_WhenTheSidebarRenders_ThenTheSameSixShow", async () => {
    await twoProjects("/all/inbox");
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const links = within(nav).getAllByRole("link");
    expect(links.map((l) => [l.textContent, l.getAttribute("href")])).toEqual([
      ["Inbox", "/all/inbox"],
      ["Product", "/all/product"],
      ["Architecture", "/all/architecture"],
      ["Plan", "/all/milestones"],
      ["Board", "/all/board"],
      ["Insights", "/all/insights"],
    ]);
  });

  it("GivenAllProjects_WhenAndyOpensProduct_ThenItAsksForAProjectAndOpensItsProductPage", async () => {
    await twoProjects("/all/product");
    expect(await screen.findByText("The Product page shows one project. Pick one:")).toBeTruthy();
    const ops = await screen.findByRole("link", { name: /Ops/ });
    expect(ops.getAttribute("href")).toBe("/p/ops/product");
  });

  it.each([
    ["/p/ai/roadmap?sel=AI-9", "/p/ai/milestones", { sel: "AI-9" }],
    ["/all/roadmap", "/all/milestones", {}],
    ["/p/ai/board/plan?sel=AI-9", "/p/ai/milestones", { sel: "AI-9" }], // AI-1291
    ["/all/board/plan", "/all/milestones", {}],
    ["/p/ai/work?view=mine", "/p/ai/board/list", { view: "mine" }],
    ["/all/work", "/all/board/list", {}],
    ["/p/ai/dashboards", "/p/ai/insights/metrics", {}],
    ["/all/dashboards", "/all/insights/metrics", {}],
    ["/p/ai/reviews", "/p/ai/insights", {}],
    ["/all/reviews", "/all/insights", {}],
    ["/p/ai/whats-new", "/p/ai/insights", {}],
    ["/p/ai/digest", "/p/ai/insights", {}],
    ["/p/ai/releases", "/p/ai/insights/releases", {}],
    ["/p/ai/brief", "/p/ai/product", {}],
    ["/p/ai/board", "/p/ai", {}],
    ["/work", "/all/board/list", {}],
    ["/dashboards", "/all/insights/metrics", {}],
  ])("GivenTheOldUrl%s_WhenOpened_ThenItRedirectsTo%s", async (from, to, search) => {
    const harness = await twoProjects(from);
    await waitFor(() => expect(pathname(harness)).toBe(to));
    expect(harness.router.state.location.search).toEqual(search);
  });

  it("GivenAnOldReviewsLinkWithAHash_WhenOpened_ThenTheHashIsKept", async () => {
    const harness = await twoProjects("/p/ai/reviews#review-security");
    await waitFor(() => expect(pathname(harness)).toBe("/p/ai/insights"));
    expect(harness.router.state.location.hash).toBe("review-security");
  });

  it("GivenTheBoard_WhenItsViewsShow_ThenStagesIdeasAndListEachHaveTheirOwnUrl", async () => {
    const harness = await twoProjects("/p/ai/board/list");
    const views = await screen.findByRole("navigation", { name: "Board views" });
    expect(
      within(views)
        .getAllByRole("link")
        .map((l) => [l.textContent, l.getAttribute("href")]),
    ).toEqual([
      ["Stages", "/p/ai"],
      ["Ideas", "/p/ai/board/ideas"],
      ["List", "/p/ai/board/list"],
      ["In flight", "/p/ai/board/in-flight"],
    ]);
    expect(within(views).getByRole("link", { name: "List" }).getAttribute("aria-current")).toBe(
      "page",
    );
    // The view sits under Board in the sidebar.
    const nav = screen.getByRole("navigation", { name: "Main" });
    expect(within(nav).getByRole("link", { name: "Board" }).getAttribute("aria-current")).toBe(
      "page",
    );
    await harness.user.click(within(views).getByRole("link", { name: "Ideas" }));
    await waitFor(() => expect(pathname(harness)).toBe("/p/ai/board/ideas"));
  });

  it("GivenMilestones_WhenAndyLooksForThem_ThenPlanIsItsOwnSidebarLinkBeforeBoard", async () => {
    // AI-1291: milestones left Board's views for a link of their own.
    await twoProjects("/p/ai/milestones");
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const labels = within(nav)
      .getAllByRole("link")
      .map((l) => l.textContent);
    expect(labels.indexOf("Plan")).toBe(labels.indexOf("Architecture") + 1);
    expect(labels.indexOf("Board")).toBe(labels.indexOf("Plan") + 1);
    const plan = within(nav).getByRole("link", { name: "Plan" });
    expect(plan.getAttribute("href")).toBe("/p/ai/milestones");
    expect(plan.getAttribute("aria-current")).toBe("page");
    expect(screen.queryByRole("navigation", { name: "Board views" })).toBeNull();
  });

  it("GivenInsights_WhenItsViewsShow_ThenStateComesFirstThenMetricsImproveAndReleases", async () => {
    await twoProjects("/p/ai/insights");
    const views = await screen.findByRole("navigation", { name: "Insights views" });
    expect(
      within(views)
        .getAllByRole("link")
        .map((l) => [l.textContent, l.getAttribute("href")]),
    ).toEqual([
      ["State", "/p/ai/insights"],
      ["Metrics", "/p/ai/insights/metrics"],
      ["Improve", "/p/ai/insights/improve"],
      ["Releases", "/p/ai/insights/releases"],
    ]);
    expect(within(views).getByRole("link", { name: "State" }).getAttribute("aria-current")).toBe(
      "page",
    );
  });

  it("GivenAllProjects_WhenInsightsOpens_ThenReleasesIsLeftOutAsItIsPerProject", async () => {
    await twoProjects("/all/insights");
    const views = await screen.findByRole("navigation", { name: "Insights views" });
    expect(
      within(views)
        .getAllByRole("link")
        .map((l) => l.textContent),
    ).toEqual(["State", "Metrics", "Improve"]);
  });

  it("GivenAProjectBoard_WhenTheSidebarRenders_ThenSettingsListsTheProjectsSectionsThenTheGlobalPages", async () => {
    await twoProjects("/p/ops");
    const settings = await screen.findByRole("navigation", { name: "Settings" });
    // AI-528: on every screen, not only settings ones; the picker stays too.
    expect(await screen.findByRole("button", { name: /OPS Ops/ })).toBeTruthy();
    expect(await within(settings).findByText("This project")).toBeTruthy();
    const links = within(settings).getAllByRole("link");
    expect(links.map((l) => l.textContent)).toEqual([
      "Setup",
      "Automation",
      "Models",
      "Limits",
      "Defaults",
      "Platform files",
      "Logo",
      "Changes",
      "GitHub",
      "Default models",
      "Notifications",
    ]);
    expect(links[3]!.getAttribute("href")).toBe("/p/ops/settings#limits");
    expect(links.some((l) => l.getAttribute("aria-current"))).toBe(false);
  });

  it("GivenAProjectSettingsSection_WhenItOpens_ThenOnlyThatSidebarLinkIsCurrent", async () => {
    const harness = await twoProjects("/p/ops/settings#limits");
    const settings = await screen.findByRole("navigation", { name: "Settings" });
    const current = () =>
      within(settings)
        .getAllByRole("link")
        .filter((l) => l.getAttribute("aria-current") === "page")
        .map((l) => l.textContent);
    await waitFor(() => expect(current()).toEqual(["Limits"]));
    await harness.user.click(within(settings).getByRole("link", { name: "Defaults" }));
    await waitFor(() => expect(current()).toEqual(["Defaults"]));
    expect(await screen.findByRole("heading", { name: "Defaults" })).toBeTruthy();
  });

  it("GivenTheSettingsGroup_WhenAndyCollapsesIt_ThenItStaysCollapsedUntilASettingsScreenOpens", async () => {
    const harness = await twoProjects("/p/ops");
    const toggle = await screen.findByRole("button", { name: "Settings" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await harness.user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const settings = screen.getByRole("navigation", { name: "Settings" });
    expect(within(settings).queryByRole("link")).toBeNull();
    await harness.user.click(screen.getByRole("link", { name: /^Board/ }));
    expect(screen.getByRole("button", { name: "Settings" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
    await harness.router.navigate({ to: "/settings/models" });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Settings" }).getAttribute("aria-expanded")).toBe(
        "true",
      ),
    );
  });

  it("GivenASettingsPage_WhenItOpens_ThenTabsLeadToTheOtherSettingsPages", async () => {
    window.localStorage.setItem("andy.scope", "p:ops");
    const harness = await twoProjects("/settings/models");
    const tabs = await screen
      .findByRole("main")
      .then((m) => within(m).findByRole("navigation", { name: "Settings pages" }));
    expect(
      within(tabs).getByRole("link", { name: "Default models" }).getAttribute("aria-current"),
    ).toBe("page");
    await harness.user.click(within(tabs).getByRole("link", { name: "Project settings" }));
    await waitFor(() => expect(pathname(harness)).toBe("/p/ops/settings"));
    expect(await screen.findByText("OPS: Ops settings")).toBeTruthy();
  });

  it("GivenAllProjects_WhenTheBoardOpens_ThenItAsksForAProject", async () => {
    await twoProjects("/all/board");
    expect(await screen.findByText("A board shows one project. Pick one:")).toBeTruthy();
    // The project links come from their own query, after the heading.
    expect((await screen.findByRole("link", { name: "OPS Ops" })).getAttribute("href")).toBe(
      "/p/ops",
    );
  });
});
