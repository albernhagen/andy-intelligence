import { expect, type Page } from "@playwright/test";
import { expectShellLoaded } from "./shell";
import { mockDashboards, waitForStableCharts } from "./dashboard-fixtures";
import { mockBriefStep } from "./setup-fixtures";
import { mockReleases } from "./release-fixtures";
import { mockBrief } from "./brief-fixtures";
import { mockDocPages } from "./doc-page-fixtures";
import type { Screen } from "./screens";
import { settle } from "./settle";

/** Screens that need more than a URL to open. */
const MOCKS: Record<string, (page: Page) => Promise<void>> = {
  // The dashboard reads use the server's real clock; serve the fixed ones.
  "all-dashboards": mockDashboards,
  dashboards: mockDashboards,
  // AI-373: the fake API has no GitHub, so the brief's state is served.
  setup: mockBriefStep,
  // AI-189: M6.10: the fake API has no GitHub, so releases are served.
  releases: mockReleases,
  // AI-484: the fake API has no GitHub, so the brief is served.
  brief: mockBrief,
  // AI-739: the fake API has no GitHub, so the sections are served.
  product: mockDocPages,
  architecture: mockDocPages,
};

/** Once per page, before `loadScreen`: the reads the fake API can't serve. */
export async function prepareScreen(page: Page, screen: Screen) {
  await MOCKS[screen.name]?.(page);
}

/** Opens the screen and waits until it, the shell and its reads have settled; safe to call again to reset. */
export async function loadScreen(page: Page, screen: Screen) {
  await page.goto(screen.url);
  if (screen.name === "agent-task") {
    // The run's id is random, so open it from its ticket's panel.
    await page.getByRole("link", { name: "Agent task · refine" }).click();
    await expect(page.getByRole("heading", { name: "Agent task · Refine" })).toBeVisible();
  }
  if (screen.name === "releases")
    await page.getByRole("button", { name: /control-plane-00043/ }).click();
  await expect(page.getByText(screen.ready).first()).toBeVisible();
  await expectShellLoaded(page);
  if (screen.name.endsWith("dashboards")) await waitForStableCharts(page);
  // Every read the screen started has landed (AI-599): a check never sees it half loaded, as the
  // phone check once caught Add project's repo picker while its repos were still loading.
  await settle(page);
}

export async function openScreen(page: Page, screen: Screen) {
  await prepareScreen(page, screen);
  await loadScreen(page, screen);
}
