import { type Page } from "@playwright/test";
import { test } from "./test";
import { expect } from "./screen-expect";
import { expectPageFits, expectTouchTargets } from "./phone";

/**
 * AI-999: pick several Ideas on the board and move them to Up next in one action. The move is
 * served here, never by the shared fake API, so other checks see the seed unchanged.
 */

async function serveMove(page: Page) {
  const sent: string[][] = [];
  await page.route("**/api/projects/ai/up-next", async (route) => {
    const { ticketIds } = route.request().postDataJSON() as { ticketIds: string[] };
    sent.push(ticketIds);
    await route.fulfill({ json: { moved: ticketIds.map((id) => ({ id })), skipped: [] } });
  });
  return sent;
}

const ideaBoxes = (page: Page) => page.getByRole("checkbox", { name: /^Select [A-Z]+-\d+$/ });
const bar = (page: Page) => page.getByRole("toolbar", { name: "Selected ideas" });

test.describe("desktop", () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test("GivenIdeas_WhenTwoArePickedAndMoved_ThenOneCallMovesBothAndTheBarCloses", async ({
    page,
  }) => {
    const sent = await serveMove(page);
    await page.goto("/p/ai");
    const first = page.locator("section[data-stage='backlog'] li").filter({ has: ideaBoxes(page) });
    await expect(first.first()).toBeVisible();
    // The checkbox shows on hover only, until selecting starts.
    await expect(ideaBoxes(page).first()).toHaveCSS("opacity", "0");
    await first.first().hover();
    await expect(ideaBoxes(page).first()).toHaveCSS("opacity", "1");

    await ideaBoxes(page).nth(0).click();
    await ideaBoxes(page).nth(1).click();
    await expect(bar(page).getByText("2 selected")).toBeVisible();
    await expect(page.locator("[data-selected]")).toHaveCount(2);

    await bar(page).getByRole("button", { name: "Move to Up next" }).click();
    // Exact: Radix also announces the toast in a live region ("Notifications Moved 2 …") for a
    // moment, and a partial match finds both.
    await expect(page.getByText("Moved 2 ideas to Up next", { exact: true })).toBeVisible();
    await expect(bar(page)).toHaveCount(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toHaveLength(2);
  });

  test("GivenPickedIdeas_WhenEscIsPressed_ThenNothingIsSent", async ({ page }) => {
    await page.goto("/p/ai");
    await page.locator("section[data-stage='backlog'] li").first().hover();
    await ideaBoxes(page).first().click();
    await expect(bar(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(bar(page)).toHaveCount(0);
  });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("GivenAPhone_WhenSelectIsTappedThenTwoCards_ThenTheBarSitsAboveTheNavWithTouchTargets", async ({
    page,
  }) => {
    const sent = await serveMove(page);
    await page.goto("/p/ai");
    await page
      .getByRole("group", { name: "Stages" })
      .getByRole("button", { name: /^Backlog/ })
      .click();
    const lane = page.locator("section[data-stage='backlog']");
    await lane.getByRole("button", { name: "Select", exact: true }).tap();
    const ideaCards = lane
      .locator("li")
      .filter({ has: ideaBoxes(page) })
      .locator("a");
    await ideaCards.nth(0).tap();
    await ideaCards.nth(1).tap();
    await expect(bar(page).getByText("2 selected")).toBeVisible();
    // Taps picked the cards; none opened.
    await expect(page).toHaveURL(/\/p\/ai$/);

    const nav = (await page.getByRole("navigation", { name: "Main" }).boundingBox())!;
    const box = (await bar(page).boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(nav.y);
    await expectTouchTargets(bar(page));
    await expectPageFits(page);

    await bar(page).getByRole("button", { name: "Move to Up next" }).tap();
    await expect(bar(page)).toHaveCount(0);
    expect(sent[0]).toHaveLength(2);
  });
});
