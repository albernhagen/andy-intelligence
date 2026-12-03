import { expect, type Page } from "@playwright/test";
import { expectShellLoaded } from "./shell";
import { mockDashboards, waitForStableCharts } from "./dashboard-fixtures";
import { mockBriefStep } from "./setup-fixtures";
import { mockReleases } from "./release-fixtures";
import { mockBrief } from "./brief-fixtures";
import type { Screen } from "./screens";

/** The seed's clock (e2e/fake-api.ts), so relative times never change. */
const SEED_NOW = new Date("2026-11-04T15:00:00.000Z");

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
};

/** Once per page, before `loadScreen`: the fixed clock and the reads the fake API can't serve. */
export async function prepareScreen(page: Page, screen: Screen) {
  await page.clock.setFixedTime(SEED_NOW);
  await MOCKS[screen.name]?.(page);
}

/** Opens the screen and waits until it and the shell have loaded; safe to call again to reset. */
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
}

export async function openScreen(page: Page, screen: Screen) {
  await prepareScreen(page, screen);
  await loadScreen(page, screen);
}
