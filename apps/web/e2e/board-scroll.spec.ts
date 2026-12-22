import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "./test";
import { expectShellLoaded } from "./shell";

/**
 * AI-998: opening a ticket kept the router's reset to the top, so working down a long lane
 * (Ideas) meant scrolling back after every ticket. The board now stays where it was while the
 * panel opens and closes, and a ticket opened from List closes back to List at its scroll.
 */

// Short enough that every board view scrolls with the seed's tickets.
test.use({ viewport: { width: 1280, height: 420 } });

type BoardRow = { stage: string; upNextRank: string | null; summary: { run: unknown } };

/** An open ticket as an idea: Backlog, no Up next place, no task running. */
const asIdea = (t: BoardRow): BoardRow =>
  t.stage === "done" || t.stage === "cancelled"
    ? t
    : { ...t, stage: "backlog", upNextRank: null, summary: { ...t.summary, run: null } };

const scrollY = (page: Page) => page.evaluate(() => window.scrollY);

/** Scrolls the window down and returns where it stopped (more than nothing). */
async function scrollDown(page: Page): Promise<number> {
  await page.evaluate(() => window.scrollTo(0, 300));
  await expect.poll(() => scrollY(page)).toBeGreaterThan(50);
  return scrollY(page);
}

/** The first of `links` wholly in the viewport, so a click needs no scroll. */
async function linkInView(page: Page, links: Locator, not?: string): Promise<Locator> {
  const { width, height } = page.viewportSize()!;
  for (const link of await links.all()) {
    const box = await link.boundingBox();
    // Clear of the open panel (640 px on the right) and of the header.
    const clear =
      box && box.y > 60 && box.y + box.height < height && box.x + box.width < width - 640;
    if (clear && (await link.getAttribute("href")) !== not) return link;
  }
  throw new Error("no ticket link in view");
}

test("the Stages board keeps its scroll while a ticket opens, switches and closes", async ({
  page,
}) => {
  // AI-910: the seed's Ideas column is short, so this page's board read shows every open ticket
  // as an idea: a long column left of where the panel opens (the shared fake server is untouched).
  await page.route("**/api/projects/ai/board", async (route) => {
    const tickets = (await (await route.fetch()).json()) as BoardRow[];
    await route.fulfill({ json: tickets.map(asIdea) });
  });
  await page.goto("/p/ai");
  await expectShellLoaded(page);
  const ideas = page.getByRole("region", { name: "Ideas" });
  await expect(ideas.getByRole("link").first()).toBeVisible();
  const at = await scrollDown(page);

  const cards = ideas.getByRole("link", { name: /AI-\d+/ });
  const first = await linkInView(page, cards);
  await first.click();
  const panel = page.getByRole("dialog");
  await expect(panel).toBeVisible();
  await expect(page).toHaveURL(/\/p\/ai\/t\/AI-\d+$/);
  expect(await scrollY(page)).toBe(at);

  // A click on another card switches the panel (AI-474); the board still doesn't move.
  const firstHref = await first.getAttribute("href");
  await (await linkInView(page, cards, firstHref ?? undefined)).click();
  await expect(page).not.toHaveURL(new RegExp(`${firstHref}$`));
  await expect(panel).toBeVisible();
  expect(await scrollY(page)).toBe(at);

  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(page).toHaveURL(/\/p\/ai$/);
  expect(await scrollY(page)).toBe(at);
});

test("a ticket opened from List closes back to List at its scroll", async ({ page }) => {
  await page.goto("/p/ai/board/list");
  await expectShellLoaded(page);
  const tickets = page.locator("main").getByRole("link", { name: /^AI-\d+/ });
  await expect(tickets.first()).toBeVisible();
  const at = await scrollDown(page);

  await (await linkInView(page, tickets)).click();
  const panel = page.getByRole("dialog");
  await expect(panel).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(page).toHaveURL(/\/p\/ai\/board\/list$/);
  await expect.poll(() => scrollY(page)).toBe(at);
});
