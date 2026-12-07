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

// AI-612: a capture taller than the viewport is taken at a viewport grown to fit it, never by
// Chromium resizing the window mid-capture (seen by the page as 1 px wide), and the size comes back.
test("a capture taller than the viewport grows it first and restores it", async ({ page }) => {
  const before = page.viewportSize()!;
  const tall = before.height * 2;
  await page.setContent(`<div id="tall" style="height:${tall}px;background:#888"></div>`);
  const sizes: { width: number; height: number }[] = [];
  const setViewportSize = page.setViewportSize.bind(page);
  page.setViewportSize = (size) => {
    sizes.push(size);
    return setViewportSize(size);
  };

  await expect(page.locator("#tall")).toShowScreen("screen-expect-tall.png");

  base(sizes[0], "grown to fit before the capture").toEqual({ width: before.width, height: tall });
  base(page.viewportSize(), "restored after").toEqual(before);
});
