import { expect, test, type Page } from "@playwright/test";
import { loadScreen, prepareScreen } from "./open-screen";
import { SCREENS, type Screen } from "./screens";

/**
 * AI-449: no silent buttons. On every screen (e2e/screens.ts, desktop) this clicks each enabled
 * button and fails, naming it, when nothing on the page changes: no new text, no opened menu, no
 * changed state, no navigation. Every write is refused before it reaches the fake API (other
 * checks share its state, AI-402), so a button that writes must show the failure, which is the
 * case most easily forgotten. A click that works but shows nothing is the bug Andy hit in AI-438.
 *
 * A button that is right to change nothing goes in ALLOWED with the reason.
 */

/** How long a click gets to change the page. A failed write's toast takes about 0.1 s. */
const WAIT_MS = 500;
/** Cap on buttons clicked per screen (ADR-0028); a screen with more fails, to be split or capped. */
const MAX_BUTTONS = 150;

/** The sidebar is the same on every screen, so its buttons are clicked on this one only. */
const SHELL_SCREEN = "board";

const ALLOWED: { name: RegExp; screen?: string; why: string }[] = [
  { name: /^Drag .+ to reorder$/, why: "a drag handle: it moves on drag or the keyboard" },
];

const MARK = "data-silent-check";

async function refuseWrites(page: Page) {
  await page.route("**/*", async (route) => {
    const request = route.request();
    if (new URL(request.url()).hostname !== "127.0.0.1") return route.abort();
    if (request.method() === "GET" || request.method() === "HEAD") return route.fallback();
    await route.fulfill({
      status: 500,
      json: { error: "Refused by the silent-button check" },
    });
  });
  await page.addInitScript(() => {
    // Every load starts clean: nothing remembered from an earlier click (a draft, a filter).
    localStorage.clear();
    sessionStorage.clear();
    // A new tab counts as something happening; none is opened.
    window.open = () => {
      document.documentElement.setAttribute("data-opened-window", String(Date.now()));
      return null;
    };
  });
}

/** Numbers the screen's buttons in document order; the same order after every reload. */
async function markButtons(page: Page, shell: boolean): Promise<number> {
  return page.evaluate(
    ({ mark, shell }) => {
      const buttons = [...document.querySelectorAll<HTMLElement>('button, [role="button"]')].filter(
        (el) => el.checkVisibility() && (shell || !el.closest("aside")),
      );
      buttons.forEach((el, i) => el.setAttribute(mark, String(i)));
      return buttons.length;
    },
    { mark: MARK, shell },
  );
}

/**
 * Waits until the page has stopped changing by itself (a read landing, a live update), so that
 * churn isn't taken for the next click's feedback. Gives up after a second.
 *
 * First waits for any write an earlier click started (the Saving bar, WriteProgress) to settle:
 * a control ignores clicks while its write is pending, so pressing it then reads as silent
 * (AI-579: the milestone page's "Approved" after "Not reviewed", on a loaded CI runner).
 */
async function quiet(page: Page) {
  await page
    .locator('[role="progressbar"][aria-label="Saving"]')
    .waitFor({ state: "detached", timeout: 5_000 })
    .catch(() => {});
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const started = performance.now();
        let last = started;
        const observer = new MutationObserver(() => (last = performance.now()));
        observer.observe(document.documentElement, {
          subtree: true,
          childList: true,
          attributes: true,
          characterData: true,
        });
        const check = () => {
          const now = performance.now();
          if (now - last < 100 && now - started < 1000) return setTimeout(check, 20);
          observer.disconnect();
          resolve();
        };
        check();
      }),
  );
}

type Press = { state: "gone" } | { state: "changed" | "silent" | "disabled"; name: string };

/**
 * Presses button `index` with the events a mouse sends, but no pointer move and no focus, so a
 * tooltip can't pass for feedback. Resolves once the page changes or WAIT_MS passes.
 */
async function press(page: Page, index: number): Promise<Press> {
  return page.evaluate(
    ({ mark, index, waitMs }) =>
      new Promise<Press>((resolve) => {
        const el = document.querySelector<HTMLElement>(`[${mark}="${index}"]`);
        if (!el || !el.checkVisibility()) return resolve({ state: "gone" });
        const name = (el.getAttribute("aria-label") ?? el.textContent ?? "").trim() || "(no name)";
        if (el.matches(":disabled, [aria-disabled='true']"))
          return resolve({ state: "disabled", name });
        const url = location.href;
        let changed = false;
        // The bar that shows while a write is in flight (WriteProgress) doesn't count: every
        // write gets it, so with it a button that writes could never fail this check.
        const isBar = (node: Node) =>
          node instanceof Element && node.matches('[role="progressbar"][aria-label="Saving"]');
        const fromBar = (record: MutationRecord) =>
          isBar(record.target) ||
          (record.type === "childList" &&
            [...record.addedNodes, ...record.removedNodes].every(isBar));
        const observer = new MutationObserver((records) => {
          if (!records.every(fromBar)) changed = true;
        });
        // A form the browser refuses to submit shows its own "fill this in" bubble.
        document.addEventListener("invalid", () => (changed = true), { capture: true, once: true });
        observer.observe(document.documentElement, {
          subtree: true,
          childList: true,
          attributes: true,
          characterData: true,
        });
        const init = { bubbles: true, cancelable: true, button: 0, view: window };
        el.dispatchEvent(new PointerEvent("pointerdown", { ...init, pointerType: "mouse" }));
        el.dispatchEvent(new MouseEvent("mousedown", init));
        el.dispatchEvent(new PointerEvent("pointerup", { ...init, pointerType: "mouse" }));
        el.dispatchEvent(new MouseEvent("mouseup", init));
        el.dispatchEvent(new MouseEvent("click", init));
        const started = performance.now();
        const check = () => {
          const done = changed || location.href !== url;
          if (!done && performance.now() - started < waitMs) return setTimeout(check, 20);
          observer.disconnect();
          // The picked option of a toggle, or the picked row of a list, is right to do nothing
          // when picked again.
          const picked = el.matches(
            '[aria-pressed="true"], [aria-selected="true"], [aria-current]:not([aria-current="false"])',
          );
          resolve({ state: done ? "changed" : picked ? "disabled" : "silent", name });
        };
        check();
      }),
    { mark: MARK, index, waitMs: WAIT_MS },
  );
}

/** A clean screen, buttons numbered again. */
async function reset(page: Page, screen: Screen): Promise<number> {
  // A click that left the app (a form post to GitHub, refused here) can still be navigating.
  for (let attempt = 0; ; attempt++) {
    try {
      await loadScreen(page, screen);
      break;
    } catch (error) {
      if (attempt === 2) throw error;
      await page.waitForLoadState("load").catch(() => {});
    }
  }
  return markButtons(page, screen.name === SHELL_SCREEN);
}

async function silentButtons(page: Page, screen: Screen): Promise<string[]> {
  const total = await reset(page, screen);
  expect(total, `${screen.name} has more buttons than the check's cap`).toBeLessThan(MAX_BUTTONS);
  const silent: string[] = [];
  for (let index = 0; index < total; index++) {
    let result: Press;
    try {
      await quiet(page);
      result = await press(page, index);
      if (result.state === "gone") {
        // An earlier click changed the screen under it: start clean and try once more.
        await reset(page, screen);
        result = await press(page, index);
      }
    } catch {
      // The click left the page (a form post, a full navigation): that is a visible change.
      await reset(page, screen);
      continue;
    }
    if (result.state === "silent") {
      const { name } = result;
      if (!ALLOWED.some((a) => a.name.test(name) && (!a.screen || a.screen === screen.name)))
        silent.push(name);
      continue;
    }
    if (result.state !== "changed") continue;
    // Close what the click opened; a click that moved to another screen needs a reload.
    if (new URL(page.url()).pathname + new URL(page.url()).search !== screen.url) {
      await reset(page, screen);
    } else {
      await page.keyboard.press("Escape");
    }
  }
  return silent;
}

for (const screen of SCREENS) {
  test(`no silent buttons on ${screen.route}`, async ({ page }) => {
    test.setTimeout(60_000);
    await prepareScreen(page, screen);
    await refuseWrites(page);
    expect(
      await silentButtons(page, screen),
      "these buttons change nothing on screen when clicked; show something, or add to ALLOWED with why",
    ).toEqual([]);
  });
}

// The check proves itself: a button that does nothing is caught, one that shows something isn't.
// On a page of its own, not a screen of the app: a screen can change by itself (a read landing, a
// live update) inside the wait, which made "Does nothing" look like it had done something (AI-467).
test("the silent-button check goes red on a button that does nothing", async ({ page }) => {
  await page.setContent("<main></main>");
  await page.evaluate((mark) => {
    const silent = document.createElement("button");
    silent.textContent = "Does nothing";
    silent.setAttribute(mark, "9001");
    const loud = document.createElement("button");
    loud.textContent = "Says so";
    loud.setAttribute(mark, "9002");
    loud.addEventListener("click", () => (loud.textContent = "Said"));
    // A write whose only sign is the shell's in-flight bar, as when a screen shows nothing.
    const barOnly = document.createElement("button");
    barOnly.textContent = "Only the bar";
    barOnly.setAttribute(mark, "9003");
    barOnly.addEventListener("click", () => {
      const bar = document.createElement("div");
      bar.setAttribute("role", "progressbar");
      bar.setAttribute("aria-label", "Saving");
      document.querySelector("main")!.before(bar);
      setTimeout(() => bar.remove(), 50);
    });
    document.querySelector("main")!.append(silent, loud, barOnly);
  }, MARK);

  expect(await press(page, 9001)).toEqual({ state: "silent", name: "Does nothing" });
  expect(await press(page, 9003)).toEqual({ state: "silent", name: "Only the bar" });
  expect(await press(page, 9002)).toEqual({ state: "changed", name: "Says so" });
});
