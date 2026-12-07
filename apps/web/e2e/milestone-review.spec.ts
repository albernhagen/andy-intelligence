import { type Page } from "@playwright/test";
import { test } from "./test";
import { expect } from "./screen-expect";
import type { MilestoneReview, MilestoneReviewView, WaitingMilestoneReview } from "@andy/contracts";
import { expectPageFits, expectTouchTargets } from "./phone";
import { expectShellLoaded } from "./shell";

/**
 * AI-483: milestone end reviews. The seed stores none, so its reads are rewritten here (the shared
 * fake API's seed must not change): OPS's approved milestone M1 with a review waiting for Andy on
 * its page, and the inbox's "Milestone reviews" section, at 1280 and 390 px.
 */

const AT = "2026-11-04T14:50:00.000Z";

const finding = (title: string, severity: "low" | "medium" | "high") => ({
  title,
  severity,
  evidence: "docs/runbooks/restore.md names no owner; OPS-7 shipped without one.",
  suggestedTicket: { title: `Fix: ${title}`, body: "Name an owner for each restore runbook." },
  epicKey: null,
});

const review: MilestoneReview = {
  projectId: "ops",
  milestoneId: "m1",
  status: "waiting",
  starts: 1,
  runId: "00000000-0000-4000-8000-0000000000bb",
  auto: true,
  startedBy: "system",
  startedAt: AT,
  error: null,
  output: {
    summary: "Restores are rehearsed; two gaps before the next milestone.",
    architecture: { summary: "Fits the brief's expectations.", findings: [] },
    security: {
      summary: "One credential is broader than it needs.",
      findings: [finding("Restore job can read every bucket", "high")],
    },
    product: {
      summary: "The outcome holds for two of three services.",
      findings: [finding("Billing has no timed restore", "medium")],
    },
  },
  outputRunId: "00000000-0000-4000-8000-0000000000bb",
  decisions: {},
  doneBy: null,
  doneAt: null,
  updatedAt: AT,
};

const view: MilestoneReviewView = {
  milestoneId: "m1",
  review,
  startsLeft: 2,
  startRefused: null,
  holdsNext: true,
};

const waiting: WaitingMilestoneReview[] = [
  {
    projectId: "ops",
    projectKey: "OPS",
    milestoneId: "m1",
    milestoneName: "M1: Restore drills",
    status: "waiting",
    open: 2,
    severe: 1,
    reason:
      "2 finding(s) (1 high or critical) to decide: turn each into a ticket or dismiss it, then mark the review done.",
    startsLeft: 2,
  },
];

async function withReview(page: Page) {
  await page.route("**/api/projects/ops/milestones/m1/review", (route) =>
    route.fulfill({ json: view }),
  );
}

test.describe("desktop", () => {
  test("milestone page: a review waiting for Andy", async ({ page }) => {
    await withReview(page);
    await page.goto("/p/ops/m/m1");
    const section = page.getByRole("region", { name: "Milestone review" });
    await expect(section.getByText("Waiting for you")).toBeVisible();
    await expect(section.getByRole("region", { name: "Security" })).toContainText(
      "Restore job can read every bucket",
    );
    await expect(section.getByRole("button", { name: "Create ticket" })).toHaveCount(2);
    await expect(section.getByRole("button", { name: "Mark review done (2 open)" })).toBeVisible();
    await expect(section.getByText("The next milestone waits")).toBeVisible();
    await expectShellLoaded(page);
    await expect(section).toShowScreen("milestone-review-waiting.png");
  });

  test("milestone page: dismiss asks for a reason", async ({ page }) => {
    await withReview(page);
    let sent: unknown = null;
    await page.route("**/api/projects/ops/milestones/m1/review/findings/*/decision", (route) => {
      sent = route.request().postDataJSON();
      return route.fulfill({ json: { review, ticket: null } });
    });
    await page.goto("/p/ops/m/m1");
    const security = page.getByRole("region", { name: "Security" });
    await security.getByRole("button", { name: "Dismiss…" }).click();
    const dismiss = security.getByRole("button", { name: "Dismiss", exact: true });
    await expect(dismiss).toBeDisabled();
    await security.getByLabel("Reason to dismiss").fill("Scoped in the next milestone.");
    await dismiss.click();
    await expect
      .poll(() => sent)
      .toEqual({
        decision: "dismiss",
        reason: "Scoped in the next milestone.",
      });
  });

  test("inbox: a milestone review waiting", async ({ page }) => {
    await page.route("**/api/milestone-reviews/waiting", (route) =>
      route.fulfill({ json: waiting }),
    );
    await page.goto("/p/ops/inbox");
    const section = page.getByRole("region", { name: "Milestone reviews" });
    const link = section.getByRole("link", { name: /M1: Restore drills review/ });
    await expect(link).toContainText("1 high or critical");
    await expect(link).toHaveAttribute("href", "/p/ops/m/m1#milestone-review");
    await expectShellLoaded(page);
  });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("phone milestone page: a review waiting for Andy", async ({ page }) => {
    await withReview(page);
    await page.goto("/p/ops/m/m1");
    const section = page.getByRole("region", { name: "Milestone review" });
    await expect(section.getByRole("button", { name: "Mark review done (2 open)" })).toBeVisible();
    await expectPageFits(page);
    await expectTouchTargets(section);
    await expect(section).toShowScreen("phone-milestone-review-waiting.png");
  });
});
