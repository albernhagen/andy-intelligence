import { type Page } from "@playwright/test";
import { test } from "./test";
import { expect } from "./screen-expect";
import { expectShellLoaded } from "./shell";
import { expectPageFits, expectTouchTargets } from "./phone";
import { mockBriefStep, mockPlanStep } from "./setup-fixtures";

/**
 * AI-373: the setup path's plan step at 1280 px (light and dark) and 390 px. AI-961: it sends
 * Andy to Plan this change on the Product page. The brief step's images come from
 * coverage.spec.ts (`screen-setup*.png`).
 */

async function openPlan(page: Page) {
  await mockPlanStep(page);
  await page.goto("/p/ai/setup");
  await expect(page.getByRole("heading", { name: "Plan the first change" })).toBeVisible();
  await expectShellLoaded(page);
}

test("setup: plan step at desktop", async ({ page }) => {
  await openPlan(page);
  await expect(page.getByRole("link", { name: "Open the Product page" })).toHaveAttribute(
    "href",
    "/p/ai/product",
  );
  await expect(page).toShowScreen("setup-plan.png");
});

test("setup: plan step dark", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await openPlan(page);
  await expect(page).toShowScreen("setup-plan-dark.png");
});

test("setup: plan step on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openPlan(page);
  await expectPageFits(page);
  await expectTouchTargets(page.locator('section[aria-labelledby^="step-"]'));
  await expect(page).toShowScreen("phone-setup-plan.png", { fullPage: true });
});

test("setup: brief step on a phone fits", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockBriefStep(page);
  await page.goto("/p/ai/setup");
  // AI-960: the step sends Andy to the Product page, which writes the brief.
  await expect(
    page.getByRole("heading", { name: "Write the brief on the Product page" }),
  ).toBeVisible();
  await expectPageFits(page);
  await expectTouchTargets(page.locator('section[aria-labelledby^="step-"]'));
});
