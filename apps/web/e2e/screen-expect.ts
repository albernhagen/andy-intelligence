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
 * screenshot as `toHaveScreenshot` does and turns only that kind of failure into a warning: the
 * test passes, notes it, and the before-and-after table lacks that image (AI-594).
 *
 * Specs import `expect` from here; lint refuses `toHaveScreenshot` elsewhere in e2e/.
 */

/** Failures that are about the picture, not the behaviour. */
const PICTURE_ONLY =
  /two consecutive stable screenshots|pixels \(ratio [\d.]+ of all image pixels\) are different/;

export const expect = base.extend({
  async toShowScreen(received: Page | Locator, name: string, options?: Options) {
    try {
      // A Page takes every option a Locator does, and fullPage too.
      await base(received as Page).toHaveScreenshot(name, options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!PICTURE_ONLY.test(message)) throw error;
      const note = `screenshot ${name} skipped: ${message
        .split("\n")
        .find((l) => PICTURE_ONLY.test(l))
        ?.trim()}`;
      test.info().annotations.push({ type: "screenshot-skipped", description: note });
      console.warn(`::warning::${note}`);
    }
    return { pass: true, name: "toShowScreen", message: () => `screenshot ${name} taken` };
  },
});
