import { type Page } from "@playwright/test";
import { test } from "./test";
import { expect } from "./screen-expect";
import type { ProjectPlan } from "@andy/contracts";
import { expectShellLoaded } from "./shell";
import { expectPageFits, expectTouchTargets } from "./phone";
import {
  PLAN_ROUND,
  PROPOSED_PLAN,
  mockApproveStep,
  mockBriefStep,
  mockPlanChat,
  mockPlanStep,
} from "./setup-fixtures";

/**
 * AI-373: the setup path's approve step at 1280 px (light and dark) and 390 px, matching the
 * approved mockup (`docs/build-log/assets/2026-11-23-design-review/screen-onboard-approve.png`).
 * The brief step's images come from coverage.spec.ts (`screen-setup*.png`).
 */

async function openApprove(page: Page, plan?: ProjectPlan) {
  await mockApproveStep(page, plan);
  await page.goto("/p/ai/setup");
  await expect(page.getByRole("heading", { name: "Approve the plan" })).toBeVisible();
  await expectShellLoaded(page);
}

test("setup: approve step at desktop", async ({ page }) => {
  await openApprove(page);
  await page
    .getByRole("group", { name: "M3: Share with friends" })
    .getByRole("button", { name: "Park" })
    .click();
  await expect(page.getByRole("button", { name: /Approve 2, park 1/ })).toBeVisible();
  await expect(page).toShowScreen("setup-approve.png");
});

test("setup: approve step dark", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await openApprove(page);
  await expect(page).toShowScreen("setup-approve-dark.png");
});

test("setup: approve step on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openApprove(page);
  await expectPageFits(page);
  await expectTouchTargets(page.locator('section[aria-labelledby^="step-"]'));
  await expect(page).toShowScreen("phone-setup-approve.png", { fullPage: true });
});

// AI-432: the plan chat: the plan step's one button, then changes asked for on the approve step.
test("setup: plan step with Claude", async ({ page }) => {
  await mockPlanStep(page);
  await page.goto("/p/ai/setup");
  await expect(page.getByRole("heading", { name: "Plan milestones with Claude" })).toBeVisible();
  await expectShellLoaded(page);
  await page.getByLabel("Anything Claude should know first?").fill("Keep it to three milestones");
  await expect(page).toShowScreen("setup-plan-chat.png");
});

for (const phone of [false, true]) {
  test(`setup: approve step with Claude${phone ? " on a phone" : ""}`, async ({ page }) => {
    if (phone) await page.setViewportSize({ width: 390, height: 844 });
    // Claude's plan: proposed in the chat by the owner's turn, not by an agent run.
    const plan: ProjectPlan = { ...PROPOSED_PLAN, proposedBy: "user:andy" };
    await mockPlanChat(page, PLAN_ROUND, plan);
    await openApprove(page, plan);
    await page.getByLabel("Ask Claude for changes").fill("Move sharing before the summary");
    await expect(page.getByRole("button", { name: "Send to Claude" })).toBeEnabled();
    if (phone) {
      await expectPageFits(page);
      await expectTouchTargets(page.locator('section[aria-labelledby^="step-"]'));
    }
    await expect(page).toShowScreen(`${phone ? "phone-" : ""}setup-approve-chat.png`, {
      fullPage: true,
    });
  });
}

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
