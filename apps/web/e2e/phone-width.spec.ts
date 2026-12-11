import { expect } from "@playwright/test";
import { test } from "./test";
import { expectPageFits } from "./phone";

/**
 * AI-325: Phone: no screen scrolls sideways. Each screen at 390 px is no wider than the viewport.
 * Screens with their own phone spec (the ticket panel, the inbox) check it there.
 */

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

const screens: { name: string; path: string; ready: string }[] = [
  { name: "board", path: "/p/ai", ready: "Story side panel" },
  { name: "busy board", path: "/p/ops", ready: "Nightly backups" },
  { name: "epic panel", path: "/p/ops/t/OPS-5", ready: "1 of 3 done" },
  { name: "dashboards", path: "/p/ai/insights/metrics", ready: "Metrics" },
  { name: "dashboards, all projects", path: "/all/insights/metrics", ready: "Metrics" },
];

for (const s of screens) {
  test(`phone width: ${s.name} fits 390 px`, async ({ page }) => {
    await page.goto(s.path);
    await expect(page.getByText(s.ready).first()).toBeVisible();
    await expectPageFits(page);
  });
}
