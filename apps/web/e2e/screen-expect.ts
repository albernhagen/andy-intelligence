import {
  expect as base,
  test,
  type Locator,
  type Page,
  type PageAssertionsToHaveScreenshotOptions as Options,
} from "@playwright/test";

/**
 * Screenshots inform and never gate (AI-464, ADR-0176). CI renders with `--update-snapshots`,
 * so a changed image never fails, but Playwright still fails a screen that won't give two
 * identical captures in a row (an animation, a scroll still running). `toShowScreen` takes the
 * screenshot as `toHaveScreenshot` does and turns only that failure into a warning: the
 * test passes, notes it, and the before-and-after table lacks that image (AI-594).
 *
 * Specs import `expect` from here; lint refuses `toHaveScreenshot` elsewhere in e2e/.
 */

/**
 * The one picture failure that can still fail CI: a changed image can't, because CI renders with
 * `--update-snapshots`. A local compare without it still fails on a diff, as it should.
 * e2e/screen-expect.spec.ts pins this text against the installed Playwright.
 */
const UNSTABLE = /two consecutive stable screenshots/;

export const expect = base.extend({
  async toShowScreen(received: Page | Locator, name: string, options?: Options) {
    const page = "page" in received ? received.page() : received;
    const viewport = page.viewportSize();
    try {
      await fitCapture(received, options);
      // A Page takes every option a Locator does, and fullPage too.
      await base(received as Page).toHaveScreenshot(name, options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!UNSTABLE.test(message)) throw error;
      const note = `screenshot ${name} skipped: ${message
        .split("\n")
        .find((l) => UNSTABLE.test(l))
        ?.trim()}`;
      test.info().annotations.push({ type: "screenshot-skipped", description: note });
      console.warn(`::warning::${note}`);
    } finally {
      if (viewport) await page.setViewportSize(viewport);
    }
    return { pass: true, name: "toShowScreen", message: () => `screenshot ${name} taken` };
  },
});

/**
 * AI-612: grows the viewport's height so the capture fits in it. A capture taller than the
 * viewport makes Chromium resize the window for the capture, and the page can see that resize
 * as a 1 px wide window: the app switched to its phone layout, which remounts the screen and
 * drops what it held only in the page (Models' unsaved route). Sized first, nothing resizes
 * mid-capture. Width never changes, so the layout is the one the spec set.
 */
async function fitCapture(received: Page | Locator, options?: Options) {
  const page = "page" in received ? received.page() : received;
  const viewport = page.viewportSize();
  if (!viewport) return;
  const height = async () => {
    // Not there (yet): toHaveScreenshot waits for it and fails as it should.
    if ("page" in received) {
      if ((await received.count()) !== 1) return 0;
      return Math.ceil(
        (await received.boundingBox({ timeout: 1000 }).catch(() => null))?.height ?? 0,
      );
    }
    if (!options?.fullPage) return 0;
    return page.evaluate(() => document.documentElement.scrollHeight);
  };
  // Growing the viewport can grow what fills it (a full-height sidebar), so measure again.
  for (let pass = 0; pass < 3; pass++) {
    const needed = await height();
    const current = page.viewportSize()!.height;
    if (needed <= current) return;
    await page.setViewportSize({ width: viewport.width, height: needed });
  }
}
