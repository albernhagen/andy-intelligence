import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "@/test/harness";
import { emulateWidth } from "@/test/phone";

/** AI-173: M7.3: Phone shell — bottom navigation below `sm` (design.md "Phone"). */

async function project(path: string) {
  const harness = renderApp(path);
  await harness.tracker.createProject({ name: "Andy Intelligence", key: "AI" });
  await harness.router.invalidate();
  return harness;
}

describe("phone shell", () => {
  beforeEach(() => emulateWidth(true));
  afterEach(() => vi.unstubAllGlobals());

  it("GivenAPhoneScreen_WhenTheShellRenders_ThenTheHeaderLeadsWithTheMark", async () => {
    await project("/p/ai/inbox");
    const [header] = (await screen.findAllByRole("banner")) as [HTMLElement];

    expect(header.firstElementChild).toBe(
      within(header).getByRole("img", { name: "andy-intelligence" }),
    );
  });

  it("GivenAPhoneScreen_WhenTheShellRenders_ThenTheBottomBarHasTheSameSixDestinations", async () => {
    await project("/p/ai/inbox");
    const nav = await screen.findByRole("navigation", { name: "Main" });
    // AI-775, AI-1291: the sidebar's six links, nothing behind a More.
    expect(
      within(nav)
        .getAllByRole("link")
        .map((l) => [l.textContent, l.getAttribute("href")]),
    ).toEqual([
      ["Inbox", "/p/ai/inbox"],
      ["Product", "/p/ai/product"],
      ["Architecture", "/p/ai/architecture"],
      ["Plan", "/p/ai/milestones"],
      ["Board", "/p/ai"],
      ["Insights", "/p/ai/insights"],
    ]);
    expect(within(nav).getByRole("link", { name: "Inbox" }).getAttribute("aria-current")).toBe(
      "page",
    );
    expect(within(nav).queryAllByRole("button")).toEqual([]);
  });

  it("GivenAPhoneScreen_WhenAndyPressesNewInTheHeader_ThenTheDialogOpens", async () => {
    const harness = await project("/p/ai/inbox");
    const [header] = (await screen.findAllByRole("banner")) as [HTMLElement];
    await harness.user.click(within(header).getByRole("button", { name: "New" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
  });

  it("GivenAPhoneScreen_WhenAndyOpensTheMenu_ThenTheSettingsPagesAreThereAndOpen", async () => {
    const harness = await project("/p/ai/inbox");
    const [header] = (await screen.findAllByRole("banner")) as [HTMLElement];
    await harness.user.click(within(header).getByRole("button", { name: "Menu" }));
    const menu = await screen.findByRole("menu");
    const items = within(menu)
      .getAllByRole("menuitem")
      .map((i) => i.textContent);
    expect(items).toEqual([
      "Chat",
      "Project settings",
      "GitHub",
      "Default models",
      "Notifications",
    ]);
    await harness.user.click(within(menu).getByRole("menuitem", { name: "GitHub" }));
    await waitFor(() => expect(harness.router.state.location.pathname).toBe("/settings/github"));
  });

  it("GivenAPhoneScreen_WhenAndyPicksChatInTheMenu_ThenTheChatDrawerOpensAndTheHeaderHasNoChatButton", async () => {
    // AI-645: the phone header has no room for a Chat button (it fits 390 px), so Chat is a menu item.
    const harness = await project("/p/ai/inbox");
    const [header] = (await screen.findAllByRole("banner")) as [HTMLElement];
    expect(within(header).queryByRole("button", { name: "Chat" })).toBeNull();
    await harness.user.click(within(header).getByRole("button", { name: "Menu" }));
    const menu = await screen.findByRole("menu");
    await harness.user.click(within(menu).getByRole("menuitem", { name: "Chat" }));
    expect(await screen.findByRole("dialog", { name: "Chat with Andy Intelligence" })).toBeTruthy();
  });

  it("GivenADesktopScreen_WhenTheShellRenders_ThenNavigationIsInTheSidebar", async () => {
    emulateWidth(false);
    await project("/p/ai/inbox");
    const nav = await screen.findByRole("navigation", { name: "Main" });
    expect(within(nav).getByRole("link", { name: "Insights" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Menu" })).toBeNull();
    expect(screen.getByRole("button", { name: "Settings" })).toBeTruthy();
  });
});
