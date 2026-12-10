import type { Page } from "@playwright/test";
import { test } from "./test";
import { expect } from "./screen-expect";

/**
 * AI-768 (ADR-0270): the ticket page's "Checked after deploy" section. The seed's projects don't
 * deploy, so these pages read AI as a Cloud Run project and AI-7 (Run cost on cards) with two
 * criteria, one ticked. A tick is served here, so the shared fake API never changes.
 */
// A refetch (the project list, the ticket) can still be inside a route handler when the test's
// checks pass; the page then closes and disposes its response ("Response has been disposed").
// Let it go quietly, as phone-pr-link.spec.ts does.
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

const CRITERIA = [
  "When Andy opens the app, the system shall show the project picker.",
  "WHEN a build ends THE SYSTEM SHALL store its cost",
];

async function deployingTicket(
  page: Page,
  postDeployCriteria: string[] | null,
): Promise<() => Record<string, unknown>> {
  let shown: Record<string, unknown> = {};
  await page.route("**/api/projects", async (route) => {
    const projects = (await (await route.fetch()).json()) as { id: string }[];
    await route.fulfill({
      json: projects.map((p) => (p.id === "ai" ? { ...p, deployKind: "cloud-run" } : p)),
    });
  });
  await page.route("**/api/tickets/AI-7", async (route) => {
    const ticket = (await (await route.fetch()).json()) as Record<string, unknown>;
    shown = { ...ticket, acceptanceCriteria: CRITERIA, postDeployCriteria };
    await route.fulfill({ json: shown });
  });
  await page.goto("/p/ai/t/AI-7");
  await expect(page.getByText("Checked after deploy")).toBeVisible();
  return () => shown;
}

test("ticket: Checked after deploy, one of two ticked", async ({ page }) => {
  const shown = await deployingTicket(page, [CRITERIA[0]!]);
  const section = page.getByRole("group", { name: "Checked after deploy" });
  await expect(section.getByText("Post-deploy check on 1 of 2 criteria")).toBeVisible();

  await section.getByText("Checked after deploy").click();
  await expect(section.getByRole("checkbox")).toHaveCount(2);
  await expect(section.getByRole("checkbox").first()).toBeChecked();
  await expect(section.getByRole("checkbox").nth(1)).not.toBeChecked();
  await expect(section).toShowScreen("ticket-post-deploy-criteria.png");

  let sent: unknown = null;
  await page.route("**/api/projects/ai/tickets/*", async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    sent = route.request().postDataJSON();
    const updatedAt = "2026-11-04T15:00:01.000Z";
    await route.fulfill({ json: { ...shown(), postDeployCriteria: CRITERIA, updatedAt } });
  });
  await section.getByText(CRITERIA[1]!).click();
  await expect.poll(() => sent).toMatchObject({ postDeployCriteria: CRITERIA });
});

test("ticket: Checked after deploy, not judged yet", async ({ page }) => {
  await deployingTicket(page, null);
  await expect(page.getByText("Not judged yet: health check only")).toBeVisible();
});

test("ticket: no Checked after deploy where the project doesn't deploy", async ({ page }) => {
  await page.goto("/p/ai/t/AI-7");
  await expect(page.getByText("Run cost on cards").first()).toBeVisible();
  await expect(page.getByText("Checked after deploy")).toHaveCount(0);
});
