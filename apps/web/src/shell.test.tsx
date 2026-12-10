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
    // AI-630: no Projects list; the picker's items carry each project's count.
    expect(screen.queryByRole("navigation", { name: "Projects" })).toBeNull();
    await harness.user.click(screen.getByRole("button", { name: /AI Andy Intelligence/ }));
    const menu = await screen.findByRole("menu");
    const ops = within(menu).getByRole("menuitem", { name: /Ops/ });
    expect(within(ops).getByLabelText("1 waiting on you")).toBeTruthy();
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
    await waitFor(() => expect(pathname(harness)).toBe("/all/roadmap"));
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

  it("GivenAProject_WhenTheHeaderRenders_ThenItShowsTenDestinationsInboxFirst", async () => {
    await twoProjects("/p/ai/inbox");
    const nav = await screen.findByRole("navigation", { name: "Main" });
    const labels = within(nav)
      .getAllByRole("link")
      .map((l) => l.textContent);
    expect(labels).toEqual([
      "Inbox",
      "Product",
      "Architecture",
      "Board",
      "Roadmap",
      "Work",
      "Dashboards",
      "Reviews",
      "What's new",
      "Releases",
    ]);
    // AI-739: where Andy steers each project.
    expect(within(nav).getByRole("link", { name: "Product" }).getAttribute("href")).toBe(
      "/p/ai/product",
    );
    expect(within(nav).getByRole("link", { name: "Architecture" }).getAttribute("href")).toBe(
      "/p/ai/architecture",
    );
    // AI-550: Releases has its own entry.
    expect(within(nav).getByRole("link", { name: "Releases" }).getAttribute("href")).toBe(
      "/p/ai/releases",
    );
    expect(within(nav).getByRole("link", { name: "What's new" }).getAttribute("href")).toBe(
      "/p/ai/whats-new",
    );
  });

  it("GivenAllProjects_WhenTheHeaderRenders_ThenProjectOnlyPagesAreLeftOut", async () => {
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
    // AI-528: on every screen, not only settings ones; the picker stays too.
    expect(await screen.findByRole("button", { name: /OPS Ops/ })).toBeTruthy();
    expect(await within(settings).findByText("Ops project")).toBeTruthy();
    const links = within(settings).getAllByRole("link");
    expect(links.map((l) => l.textContent)).toEqual([
      "Setup",
      "Automation",
      "Models",
      "Limits",
      "Defaults",
      "Notifications",
      "Platform files",
      "Logo",
      "Changes",
      "GitHub",
      "Your computers",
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
