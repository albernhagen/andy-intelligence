import { test, type Page } from "@playwright/test";
import { expect } from "./screen-expect";
import type { ProjectPlan } from "@andy/contracts";
import { expectShellLoaded } from "./shell";
import { expectPageFits, expectTouchTargets } from "./phone";
import {
  CHAT_ROUND,
  PLAN_ROUND,
  PROPOSED_PLAN,
  mockApproveStep,
  mockBriefChat,
  mockBriefStep,
  mockPlanChat,
  mockPlanStep,
} from "./setup-fixtures";

/**
 * AI-373: the setup path's approve step at 1280 px (light and dark) and 390 px, matching the
 * approved mockup (`docs/build-log/assets/2026-11-23-design-review/screen-onboard-approve.png`).
 * The brief step's images come from coverage.spec.ts (`screen-setup*.png`).
 */

const SEED_NOW = new Date("2026-11-04T15:00:00.000Z");

async function openApprove(page: Page, plan?: ProjectPlan) {
  await page.clock.setFixedTime(SEED_NOW);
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

// AI-421: a round of the brief chat: the conversation, the draft's questions (AI-502) answered in place.
for (const phone of [false, true]) {
  test(`setup: brief chat round${phone ? " on a phone" : ""}`, async ({ page }) => {
    if (phone) await page.setViewportSize({ width: 390, height: 844 });
    await page.clock.setFixedTime(SEED_NOW);
    await mockBriefStep(page);
    await mockBriefChat(page, CHAT_ROUND.chat, CHAT_ROUND.draft);
    await page.goto("/p/ai/setup");
    await expect(page.getByText("Draft it with Claude")).toBeVisible();
    await page
      .getByRole("listitem", { name: "Question: Which cloud should it run on?" })
      .getByLabel("Your own answer")
      .fill("GCP, scale to zero");
    if (phone) {
      await expectPageFits(page);
      await expectTouchTargets(page.locator('section[aria-labelledby^="step-"]'));
    }
    await expect(page).toShowScreen(`${phone ? "phone-" : ""}setup-brief-chat.png`, {
      fullPage: true,
    });
  });
}

// AI-432: the plan chat: the plan step's one button, then changes asked for on the approve step.
test("setup: plan step with Claude", async ({ page }) => {
  await page.clock.setFixedTime(SEED_NOW);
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
  await page.clock.setFixedTime(SEED_NOW);
  await mockBriefStep(page);
  await page.goto("/p/ai/setup");
  // AI-412: the notes page first, then the form.
  await expect(page.getByText("Start from your notes")).toBeVisible();
  await expectPageFits(page);
  await expectTouchTargets(page.locator('section[aria-labelledby^="step-"]'));
  await page.getByRole("button", { name: "Skip, fill in by hand" }).click();
  await expect(page.getByText("What are you building, and for whom?")).toBeVisible();
  await expectPageFits(page);
  await expectTouchTargets(page.locator('section[aria-labelledby^="step-"]'));
});
