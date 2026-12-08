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
  it("GivenTheDesktopShell_WhenItRenders_ThenTheSidebarOpensWithTheMarkAndProductName", async () => {
    await twoProjects("/p/ai");
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const sidebar = nav.closest("aside")!;

    const brand = sidebar.firstElementChild!;
    expect(brand.textContent).toBe("andy-intelligence");
    expect(brand.querySelector("svg[data-logo]")).toBeTruthy();
  });

  it("GivenItemsInTwoProjects_WhenAProjectScreenIsOpen_ThenTheSidebarCountsEachProject", async () => {
    const harness = await twoProjects("/p/ai");
    const main = await screen.findByRole("navigation", { name: "Main" });
    expect(await within(main).findByRole("link", { name: "Inbox 1 waiting on you" })).toBeTruthy();
    const projects = screen.getByRole("navigation", { name: "Projects" });
    expect(
      within(projects).getByRole("link", { name: "Ops 1 waiting on you" }).getAttribute("href"),
    ).toBe("/p/ops");
    expect(pathname(harness)).toBe("/p/ai");
  });

  it("GivenItemsInTwoProjects_WhenAllProjectsIsOpen_ThenTheInboxCountsAllOfThem", async () => {
    await twoProjects("/all/work");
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

  it("GivenTheSidebar_WhenAndyPicksAProject_ThenTheSameScreenShowsThatProject", async () => {
    const harness = await twoProjects("/all/inbox");
    const { user } = harness;
    // AI-629: the Projects list is the desktop's one picker; no dropdown beside it.
    expect(screen.queryByRole("button", { name: /All projects/ })).toBeNull();
    const projects = await screen.findByRole("navigation", { name: "Projects" });
    const all = within(projects).getByRole("link", { name: "All projects 2 waiting on you" });
    expect(all.getAttribute("aria-current")).toBe("page");
    expect(within(projects).getByRole("link", { name: "Add project" }).getAttribute("href")).toBe(
      "/projects/new",
    );

    await user.click(within(projects).getByRole("link", { name: "Ops 1 waiting on you" }));
    await waitFor(() => expect(pathname(harness)).toBe("/p/ops/inbox"));
    expect(
      within(projects)
        .getByRole("link", { name: "Ops 1 waiting on you" })
        .getAttribute("aria-current"),
    ).toBe("page");
    expect(screen.getByRole("link", { name: "Board" }).getAttribute("href")).toBe("/p/ops");
  });

  it("GivenNoProjects_WhenTheSidebarRenders_ThenProjectsStillOffersAddProject", async () => {
    renderApp("/all/inbox");
    const projects = await screen.findByRole("navigation", { name: "Projects" });
    expect(within(projects).getByRole("link", { name: "Add project" }).getAttribute("href")).toBe(
      "/projects/new",
    );
  });

  it("GivenAProjectWasLastUsed_WhenAndyOpensHome_ThenItsInboxOpens", async () => {
    window.localStorage.setItem("andy.scope", "p:ops");
    const harness = await twoProjects("/");
    await waitFor(() => expect(pathname(harness)).toBe("/p/ops/inbox"));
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
    const projects = screen.getByRole("navigation", { name: "Projects" });
    expect(
      within(projects)
        .getByRole("link", { name: /Andy Intelligence/ })
        .getAttribute("aria-current"),
    ).toBe("page");
  });

  it("GivenAProject_WhenTheHeaderRenders_ThenItShowsEightDestinationsInboxFirst", async () => {
    await twoProjects("/p/ai/inbox");
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const labels = within(nav)
      .getAllByRole("link")
      .map((l) => l.textContent);
    expect(labels).toEqual([
      "Inbox",
      "Board",
      "Roadmap",
      "Work",
      "Dashboards",
      "Reviews",
      "What's new",
      "Releases",
    ]);
    // AI-550: Releases has its own entry.
    expect(within(nav).getByRole("link", { name: "Releases" }).getAttribute("href")).toBe(
      "/p/ai/releases",
    );
    expect(within(nav).getByRole("link", { name: "What's new" }).getAttribute("href")).toBe(
      "/p/ai/whats-new",
    );
  });

  it("GivenAllProjects_WhenTheHeaderRenders_ThenWhatsNewIsLeftOut", async () => {
    await twoProjects("/all/inbox");
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const labels = within(nav)
      .getAllByRole("link")
      .map((l) => l.textContent);
    expect(labels).toEqual(["Inbox", "Board", "Roadmap", "Work", "Dashboards", "Reviews"]);
  });

  it("GivenAProjectBoard_WhenTheSidebarRenders_ThenSettingsListsTheProjectsSectionsThenTheGlobalPages", async () => {
    await twoProjects("/p/ops");
    const settings = await screen.findByRole("navigation", { name: "Settings" });
    // AI-528: on every screen, not only settings ones; the projects stay too.
    expect(await screen.findByRole("navigation", { name: "Projects" })).toBeTruthy();
    expect(await within(settings).findByText("Ops project")).toBeTruthy();
    const links = within(settings).getAllByRole("link");
    expect(links.map((l) => l.textContent)).toEqual([
      "Setup",
      "Automation",
      "Models",
      "Limits",
      "Defaults",
      "Notifications",
      "Baseline",
      "Logo",
      "Changes",
      "GitHub",
      "Local runners",
      "Models",
      "Email",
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
    expect(within(tabs).getByRole("link", { name: "Models" }).getAttribute("aria-current")).toBe(
      "page",
    );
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
