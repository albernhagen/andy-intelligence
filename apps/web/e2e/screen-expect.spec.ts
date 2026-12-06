import { expect as base } from "@playwright/test";
import { test } from "./test";
import { expect } from "./screen-expect";

/**
 * AI-594: toShowScreen turns only an unstable screen into a warning. Screenshots are taken only
 * when SCREENSHOT_COMPARE=1 (CI), so that is where this runs; it pins the wrapper to the installed
 * Playwright's error text, which an upgrade could reword.
 */
test.skip(process.env.SCREENSHOT_COMPARE !== "1", "screenshots run only with SCREENSHOT_COMPARE=1");

test("an unstable screen passes with a screenshot-skipped note", async ({ page }) => {
  await page.setContent(
    `<p id="tick" style="width:200px">0</p>
     <script>let i = 0; setInterval(() => { tick.textContent = String(++i); }, 30);</script>`,
  );
  await expect(page.locator("#tick")).toShowScreen("screen-expect-unstable.png", { timeout: 3000 });
  base(test.info().annotations.map((a) => a.type)).toContain("screenshot-skipped");
});

test("a missing element still fails", async ({ page }) => {
  await page.setContent("<p>nothing to see</p>");
  const failed = await expect(page.locator("#absent"))
    .toShowScreen("screen-expect-missing.png", { timeout: 1000 })
    .then(() => false)
    .catch(() => true);
  base(failed, "toShowScreen must not swallow a missing element").toBe(true);
});
