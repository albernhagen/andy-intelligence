import { type Page } from "@playwright/test";
import { test } from "./test";
import { expect } from "./screen-expect";
import { settle } from "./settle";

/**
 * AI-842: with the change-signal listener connected, a view refreshes when its project's signal
 * moves, polls only as a safety net, falls back to 5 s polling when the listener fails, and holds
 * no listener while the tab is hidden. The signals come from e2e/live-signals.ts, not Firestore.
 */

test.use({ viewport: { width: 1280, height: 800 } });

const CHANGED = "Changed by someone else";

async function openBoard(page: Page) {
  await page.addInitScript(() => (window.__liveSignalsOn = true));
  await page.goto("/p/ai");
  await expect(page.locator("section[data-stage] li").first()).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__liveSignalListeners?.())).toBe(1);
  // Connecting refetches once; let it end so the checks below count only later reads.
  await settle(page);
}

/** Another actor renames every ticket; served here so the shared fake API stays unchanged. */
async function renameOnTheServer(page: Page) {
  let reads = 0;
  await page.route("**/api/projects/ai/board", async (route) => {
    reads++;
    const response = await route.fetch();
    const tickets = (await response.json()) as { title: string }[];
    await route.fulfill({ response, json: tickets.map((t) => ({ ...t, title: CHANGED })) });
  });
  return () => reads;
}

async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate((h) => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => (h ? "hidden" : "visible"),
    });
    Object.defineProperty(document, "hidden", { configurable: true, get: () => h });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
}

test("GivenTheListenerConnected_WhenTheProjectSignalMoves_ThenTheBoardShowsTheChangeWithin2s", async ({
  page,
}) => {
  await openBoard(page);
  const reads = await renameOnTheServer(page);
  await expect(page.getByText(CHANGED)).toHaveCount(0);
  expect(reads()).toBe(0);

  await page.evaluate(() => window.__bumpLiveSignal?.("ai"));
  await expect(page.getByText(CHANGED).first()).toBeVisible({ timeout: 2_000 });
});

test("GivenTheListenerConnected_WhenItFails_ThenTheBoardPollsEvery5s", async ({ page }) => {
  await openBoard(page);
  const reads = await renameOnTheServer(page);

  await page.evaluate(() => window.__failLiveSignals?.());
  // One refetch at once, then the 5 s pace.
  await expect.poll(reads, { timeout: 2_000 }).toBeGreaterThanOrEqual(1);
  await expect.poll(reads, { timeout: 7_000 }).toBeGreaterThanOrEqual(2);
  await expect(page.getByText("Updates delayed")).toHaveCount(0);
});

test("GivenTheTabHidden_WhenChecked_ThenNoListenerIsHeldUntilItIsShownAgain", async ({ page }) => {
  await openBoard(page);
  await setHidden(page, true);
  expect(await page.evaluate(() => window.__liveSignalListeners?.())).toBe(0);
  await setHidden(page, false);
  await expect.poll(() => page.evaluate(() => window.__liveSignalListeners?.())).toBe(1);
});
