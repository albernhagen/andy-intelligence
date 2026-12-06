import type { Page } from "@playwright/test";

/**
 * AI-599: a check waits on what the app is doing, never on a window of time. The page has
 * settled when the app has nothing in flight (`window.__appIdle`, e2e/app-idle.ts: no request,
 * no write, no failed write still deciding on its toast) and two rendered frames in a row
 * changed nothing in the DOM: whatever the last response set off has been committed.
 *
 * A page whose DOM keeps changing while the app is idle (an animation, a timer) never settles:
 * it fails after `MAX_FRAMES` such frames. Frames with a request in flight don't count, so a slow
 * response is waited for (the test's own timeout stops a hung one); the cap never decides a result.
 */
export const MAX_FRAMES = 600;

/** Starts the error a page that never settles fails with, so a check can tell it from others. */
export const NEVER_SETTLED = "never settled";

/** Frames in a row with nothing in flight and no DOM change. */
const QUIET_FRAMES = 2;

/** The arguments `settleInPage` takes, for a check that runs it inside its own evaluate. */
export const SETTLE = {
  quietFrames: QUIET_FRAMES,
  maxFrames: MAX_FRAMES,
  neverSettled: NEVER_SETTLED,
};

/** Settles the page. Plain data in, so it runs inside `page.evaluate` as well. */
export function settleInPage(args: {
  quietFrames: number;
  maxFrames: number;
  neverSettled: string;
}): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let changed = false;
    const observer = new MutationObserver(() => (changed = true));
    observer.observe(document.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      characterData: true,
    });
    let quiet = 0;
    let frames = 0;
    const frame = () => {
      const idle = window.__appIdle?.() ?? true;
      quiet = idle && !changed ? quiet + 1 : 0;
      if (quiet >= args.quietFrames) {
        observer.disconnect();
        return resolve();
      }
      if (idle && changed) frames++;
      changed = false;
      if (frames >= args.maxFrames) {
        observer.disconnect();
        return reject(
          new Error(`${args.neverSettled}: still changing after ${args.maxFrames} frames`),
        );
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
}

/** Waits until the page has settled (see above). */
export async function settle(page: Page) {
  await page.evaluate(settleInPage, SETTLE);
}
