import { type Page } from "@playwright/test";
import { test } from "./test";
import { expect } from "./screen-expect";
import { deployEnvStep } from "@andy/domain";
import { onboardingFixture } from "../src/lib/onboarding-fixture";
import { expectShellLoaded } from "./shell";
import { expectPageFits, expectTouchTargets } from "./phone";
import { mockBriefStep, mockOnboarding, mockPlanStep } from "./setup-fixtures";

/**
 * AI-381: the setup path's GitHub and terminal steps at 1280 px (light and dark) and 390 px: a
 * hand step with its commands, link and Mark done, a live step the App couldn't read, and the
 * repo limits naming what fails. Beside setup.spec.ts (AI-373's approve step).
 */

/** The reviewer token step is current: everything before it done, it waits for a mark. */
const AT_REVIEWER_TOKEN = onboardingFixture(
  {
    reviewer_token: "not_yet",
    agent_environment: "not_yet",
    proving_refine: "not_yet",
    builds_on: "not_yet",
  },
  { marked: ["reusable_workflows"] },
);

async function openStep(page: Page, onboarding = AT_REVIEWER_TOKEN, heading = "Reviewer token") {
  await mockBriefStep(page);
  await mockOnboarding(page, onboarding);
  await page.goto("/p/ai/setup");
  await expect(page.getByRole("heading", { name: heading })).toBeVisible();
  await expectShellLoaded(page);
}

test("setup: hand step at desktop", async ({ page }) => {
  await openStep(page);
  await expect(
    page.getByText("npx -y github:albernhagen/andy-intelligence#v1.18.0 token albernhagen/widgets"),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: /Open Actions secrets/ })).toHaveAttribute(
    "href",
    "https://github.com/albernhagen/widgets/settings/secrets/actions",
  );
  await expect(page).toShowScreen("setup-hand-step.png");
});

test("setup: hand step dark", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await openStep(page);
  await expect(page).toShowScreen("setup-hand-step-dark.png");
});

test("setup: hand step on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openStep(page);
  await expectPageFits(page);
  await expectTouchTargets(page.locator('section[aria-labelledby^="step-"]'));
  await expect(page).toShowScreen("phone-setup-hand-step.png", { fullPage: true });
});

test("setup: unreadable live step and failing limits", async ({ page }) => {
  await openStep(
    page,
    onboardingFixture(
      {
        repo_settings: "unknown",
        reusable_workflows: "not_yet",
        reviewer_token: "not_yet",
        agent_environment: "not_yet",
        proving_refine: "not_yet",
        builds_on: "not_yet",
      },
      { failingLimits: true },
    ),
    "Apply the repo settings",
  );
  await expect(page.getByText("The repo fails 2 limits")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Mark done/ })).toBeVisible();
  // AI-534: a second, longer step keeps its footer (and so its buttons) in view too.
  await expect(page.getByTestId("step-actions")).toBeInViewport({ ratio: 1 });
  await expect(page).toShowScreen("setup-unknown-step.png");
});

/** AI-1505: the deploy kind is none, but a workflow deploys on push: Andy sets Own workflow (AI-1517). */
function deploysAnyway() {
  const onboarding = onboardingFixture({ deploy_env: "not_yet" });
  const notice = deployEnvStep({
    deployKind: "none",
    deployWorkflow: null,
    deployed: false,
    workflows: { kind: "read", value: ["deploy-prod.yml"] },
    ownWorkflows: ["deploy-prod.yml"],
    why: null,
    branch: "main",
    marked: false,
    github: (label, path) => ({ label, url: `https://github.com/albernhagen/widgets${path}` }),
    command: "",
  });
  return {
    ...onboarding,
    steps: onboarding.steps.map((s) =>
      s.key === "deploy_env" ? { ...s, ...notice, owner: "andy" as const } : s,
    ),
  };
}

for (const [size, width, height] of [
  ["desktop", 1280, 800],
  ["phone", 390, 844],
] as const) {
  test(`setup: a workflow deploys with deploy kind none, ${size}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openStep(page, deploysAnyway(), "Deploy environments");
    const card = page.locator('section[aria-labelledby="step-deploy_env-title"]');
    await expect(card.getByText(/Set the deploy kind to Own workflow/)).toBeVisible();
    await expect(card.getByRole("link", { name: /Open the workflow/ })).toBeVisible();
    await expect(card.getByRole("link", { name: "Open the setting" })).toBeInViewport();
    await expectPageFits(page);
    await expect(page).toShowScreen(`${size}-setup-deploy-notice.png`, { fullPage: true });
  });
}

/** AI-439: Model routing is current: its save hasn't happened yet (AI-541 normally saves it). */
const AT_MODEL_ROUTING = onboardingFixture(
  { model_routing: "not_yet", proving_refine: "not_yet", builds_on: "not_yet" },
  { marked: ["reusable_workflows", "reviewer_token", "agent_environment"] },
);

test("setup: confirm model routing at desktop", async ({ page }) => {
  await openStep(page, AT_MODEL_ROUTING, "Model routing");
  const card = page.locator('section[aria-labelledby="step-model_routing-title"]');
  // AI-777, AI-1046: the five step groups.
  for (const name of ["Chat", "Planning", "Building", "Reviewing", "Weekly reviews"]) {
    await expect(card.getByRole("group", { name, exact: true })).toBeVisible();
  }
  await expect(card.getByRole("button", { name: /Save this routing/ })).toBeEnabled();
  // AI-534: the step's primary button stays in view at 1280x800 without scrolling.
  await expect(card.getByRole("button", { name: /Save this routing/ })).toBeInViewport();
  await expect(card.getByRole("link", { name: "Change the routing" })).toHaveAttribute(
    "href",
    "/p/ai/settings#models",
  );
  await expect(page).toShowScreen("setup-model-routing.png", { fullPage: true });
});

test("setup: confirm model routing on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openStep(page, AT_MODEL_ROUTING, "Model routing");
  await expect(page.getByRole("group", { name: "Building", exact: true })).toBeVisible();
  // AI-534: above the bottom bar, not under it.
  const save = page.getByRole("button", { name: /Save this routing/ });
  await expect(save).toBeInViewport();
  const nav = await page.getByRole("navigation", { name: "Main" }).boundingBox();
  const button = await save.boundingBox();
  expect(button!.y + button!.height).toBeLessThanOrEqual(nav!.y);
  await expectPageFits(page);
  await expectTouchTargets(page.locator('section[aria-labelledby^="step-"]'));
  await expect(page).toShowScreen("phone-setup-model-routing.png", { fullPage: true });
});

/** AI-566: the App's steps run on their own; only the platform files PR is Andy's so far. */
const APP_AT_WORK = onboardingFixture({
  baseline_pr: "not_yet",
  repo_settings: "not_yet",
  proving_refine: "not_yet",
  builds_on: "not_yet",
});

test("setup: the system's steps are progress lines, Andy's the cards", async ({ page }) => {
  await openStep(page, APP_AT_WORK, "Merge the platform files PR");
  const card = page.locator('section[aria-labelledby="step-baseline_pr-title"]');
  await expect(card.getByText(/^Step 1 of \d+/)).toBeVisible();
  const progress = page.getByRole("region", { name: "What the system does" });
  await expect(progress.getByRole("button")).toHaveCount(0);
  const settings = progress.getByRole("listitem", { name: "Apply the repo settings: In progress" });
  await expect(settings.getByText("not done yet")).toBeVisible();
  await expect(settings.getByRole("link", { name: /Open the repo's rulesets/ })).toHaveAttribute(
    "href",
    "https://github.com/albernhagen/widgets/settings/rules",
  );
  await expect(progress.getByRole("listitem", { name: "Repo and GitHub App: Done" })).toBeVisible();
  await expect(page).toShowScreen("setup-system-progress.png", { fullPage: true });
});

test("setup: every step done links to the plan", async ({ page }) => {
  await mockPlanStep(page, true);
  await mockOnboarding(page, onboardingFixture());
  await page.goto("/p/ai/setup");
  await expect(page.getByRole("heading", { name: /is set up$/ })).toBeVisible();
  await expectShellLoaded(page);
  await page.getByRole("button", { name: /Open the plan/ }).click();
  await expect(page).toHaveURL(/\/p\/ai\/milestones$/);
});
