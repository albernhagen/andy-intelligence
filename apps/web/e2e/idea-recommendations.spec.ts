import { type Page } from "@playwright/test";
import { test } from "./test";
import { expect } from "./screen-expect";

/**
 * AI-1292: Board → Ideas shows the ideas review's recommendation on each row, filters by it and
 * accepts the shown ones through the page's own moves. Writes are served here, never by the
 * shared fake API, so other checks see the seed unchanged.
 */

async function serveWrites(page: Page) {
  const sent = { upNext: [] as string[][], dropped: [] as string[], reviews: 0 };
  await page.route("**/api/projects/ai/up-next", async (route) => {
    const { ticketIds } = route.request().postDataJSON() as { ticketIds: string[] };
    sent.upNext.push(ticketIds);
    await route.fulfill({ json: { moved: ticketIds.map((id) => ({ id })), skipped: [] } });
  });
  await page.route("**/api/projects/ai/tickets/*/cancel", async (route) => {
    sent.dropped.push(route.request().url());
    await route.fulfill({ json: {} });
  });
  await page.route("**/api/projects/ai/ideas/review", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    sent.reviews += 1;
    await route.fulfill({
      json: {
        projectId: "ai",
        at: "2026-11-04T15:00:00.000Z",
        by: "owner",
        status: "failed",
        failure: "Chat is off (no API key).",
        summary: "",
        recommendations: [],
        ideaCount: 3,
        leftOut: 0,
        fingerprint: "x",
        runId: null,
      },
    });
  });
  return sent;
}

const panel = (page: Page) => page.getByRole("region", { name: "Ideas review" });
const rows = (page: Page) => page.locator("[data-idea-row]");

test.use({ viewport: { width: 1280, height: 800 } });

test("GivenAStoredReview_WhenIdeasOpens_ThenEachRowShowsItsRecommendationAndTheFilterNarrows", async ({
  page,
}) => {
  await page.goto("/p/ai/board/ideas");
  await expect(panel(page).getByText("by Autopilot")).toBeVisible();
  await expect(panel(page).getByText("one serves the current milestone")).toBeVisible();
  await expect(rows(page).locator("[data-idea-rec='up_next']")).toHaveCount(1);
  await expect(page.getByText("Serves the current milestone.")).toBeVisible();

  await panel(page).getByRole("button", { name: "Drop (1)", exact: true }).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).locator("[data-idea-rec='drop']")).toHaveCount(1);
});

test("GivenUpNextShown_WhenAccepted_ThenOnlyThoseMoveToUpNext", async ({ page }) => {
  const sent = await serveWrites(page);
  await page.goto("/p/ai/board/ideas");
  await panel(page).getByRole("button", { name: "Up next (1)", exact: true }).click();
  await expect(rows(page)).toHaveCount(1);
  const id = await rows(page).first().getAttribute("data-idea-row");

  await panel(page).getByRole("button", { name: "Accept 1 recommendation" }).click();

  await expect.poll(() => sent.upNext).toEqual([[id]]);
  expect(sent.dropped).toEqual([]);
});

test("GivenChatOff_WhenReviewAgainIsPressed_ThenThePanelSaysWhyAndKeepsTheStoredOne", async ({
  page,
}) => {
  const sent = await serveWrites(page);
  await page.goto("/p/ai/board/ideas");
  await panel(page).getByRole("button", { name: "Review again" }).click();
  await expect(panel(page).getByText("The review couldn't run: Chat is off")).toBeVisible();
  await expect(rows(page).locator("[data-idea-rec='up_next']")).toHaveCount(1);
  expect(sent.reviews).toBe(1);
});
