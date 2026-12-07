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
    try {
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
    }
    return { pass: true, name: "toShowScreen", message: () => `screenshot ${name} taken` };
  },
});
