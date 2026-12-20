import type { Page } from "@playwright/test";
import type { Onboarding } from "@andy/contracts";
import { onboardingFixture } from "../src/lib/onboarding-fixture";

/**
 * AI-373: the setup path's reads for the screenshots. The fake API (e2e/fake-api.ts) has no
 * GitHub connection, so the brief's state is served here; the plan step also gets the
 * project's milestones. Everything else (shell, project, checklist) comes from the seeded fake API.
 */

const PROJECT = "ai";

/** AI-381: the onboarding steps, served as given (the fake API has no GitHub). */
export async function mockOnboarding(page: Page, onboarding: Onboarding) {
  await page.route(`**/api/projects/${PROJECT}/onboarding*`, (route) =>
    route.fulfill({ json: onboarding }),
  );
}

/** Every GitHub and terminal step done; the refine and builds still to come. */
export const HAND_STEPS_DONE = onboardingFixture(
  { proving_refine: "not_yet", builds_on: "not_yet" },
  { marked: ["reusable_workflows", "reviewer_token", "agent_environment"] },
);

/** AI-960: the brief step, with no brief on the default branch yet: it links the Product page. */
export async function mockBriefStep(page: Page) {
  await mockOnboarding(page, HAND_STEPS_DONE);
  await page.route(`**/api/projects/${PROJECT}/brief`, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: { readable: true, onDefaultBranch: false } })
      : route.fallback(),
  );
}

/**
 * AI-961: the plan step: the brief merged, and the milestones given (none: not planned yet; an
 * approved one: the first plan change was approved).
 */
export async function mockPlanStep(page: Page, approved = false) {
  await mockOnboarding(page, HAND_STEPS_DONE);
  await page.route(`**/api/projects/${PROJECT}/brief`, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: { readable: true, onDefaultBranch: true } })
      : route.fallback(),
  );
  const milestones = approved
    ? [
        {
          id: "m1",
          projectId: PROJECT,
          name: "M1: Sign-in and one imported run",
          outcome: "You sign in and see one run pulled from the watch.",
          order: 1,
          status: "approved",
          createdAt: "2026-11-04T14:00:00.000Z",
          updatedAt: "2026-11-04T14:00:00.000Z",
        },
      ]
    : [];
  await page.route(`**/api/projects/${PROJECT}/milestones`, (route) =>
    route.request().method() === "GET" ? route.fulfill({ json: milestones }) : route.fallback(),
  );
}
