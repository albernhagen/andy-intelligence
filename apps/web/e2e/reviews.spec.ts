import { test } from "./test";
import { expect } from "./screen-expect";
import { expectPageFits, expectTouchTargets } from "./phone";
import { expectShellLoaded } from "./shell";

/**
 * AI-584: the Reviews page over the seeded fake API (e2e/fake-api.ts): OPS has a security run 3
 * days old (one open high risk, one dismissed) and a 20-day-old weekly architecture run; design
 * and product never ran; the merged PR audit's week was skipped (AI-1508); an earlier milestone-end review of M2 lists apart (AI-770). AI has none. Decisions are intercepted so the seed never changes.
 */

test.describe("desktop", () => {
  test("project reviews: each type's state, findings and a never-run type", async ({ page }) => {
    await page.goto("/p/ops/insights");
    const security = page.getByRole("region", { name: "Security" });
    await expect(security).toContainText("Concerns");
    await expect(security).toContainText("3 days ago");
    await expect(security.getByLabel("Open findings by severity")).toContainText("1 high");
    await expect(security.getByRole("link", { name: "PR #12" })).toHaveAttribute(
      "href",
      "https://github.com/albernhagen/ops-infra/pull/12",
    );
    await expect(security.getByText("Restore job can read every bucket")).toBeVisible();
    await expect(security.getByRole("button", { name: "Create ticket" })).toHaveCount(1);
    await security.getByText("Decided (1)").click();
    await expect(security.getByText("Dismissed: Names hold no secrets.")).toBeVisible();

    const architecture = page.getByRole("region", { name: "Architecture" });
    await expect(architecture).toContainText("Stale");
    await expect(architecture).toContainText("Covers milestone M2: Backups.");
    await expect(architecture).toContainText(/Weekly review, \d{4}-\d{2}-\d{2}/);
    // AI-770: the earlier milestone-end review never stands in as a type's latest run.
    await expect(architecture.getByText("Two schedulers start restores")).toHaveCount(0);

    // AI-592: two security runs chart a trend; one architecture run doesn't yet.
    const trends = security.getByRole("group", { name: "Security trends, last 12 weeks" });
    await expect(trends.getByText("Open findings by severity")).toBeVisible();
    await expect(trends.getByText("New vs closed per week")).toBeVisible();
    await expect(trends.getByRole("list", { name: "Verdict per week" }).locator("li")).toHaveCount(
      12,
    );
    await expect(trends).toContainText("days old on average");
    await expect(architecture).toContainText("Trends start after the second run.");

    const design = page.getByRole("region", { name: "Design" });
    await expect(design).toContainText("No recurring review yet");
    await expectShellLoaded(page);
    // The sidebar marks Insights; the page is its State view (AI-775).
    await expect(
      page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Insights" }),
    ).toHaveAttribute("aria-current", "page");
  });

  test("project reviews: the weekly summary leads, risks link to their findings", async ({
    page,
  }) => {
    await page.goto("/p/ops/insights");
    const summary = page.getByRole("region", { name: "State of the system" });
    await expect(summary).toContainText("Watch");
    await expect(summary).toContainText("Week of 2026-11-02");
    await expect(summary).toContainText("Backups are sound; one high security risk is still open.");
    await expect(summary.getByText("Security: the snapshot expiry risk closed.")).toBeVisible();
    // AI-1361: what the product and its architecture gained, linked to their PRs, and the cost.
    const product = summary.getByRole("list", { name: "What you can do now" });
    await expect(product).toContainText("restore one table");
    await expect(product.getByRole("link", { name: "PR #41" })).toHaveAttribute(
      "href",
      "https://github.com/acme/ops/pull/41",
    );
    await expect(summary.getByRole("list", { name: "How it's built" })).toContainText(
      "scheduled job",
    );
    await expect(summary).toContainText(
      "Model calls: $0.42 this week so far, $0.42 in 2026-11 so far",
    );
    const risk = summary
      .getByRole("list", { name: "Top risks" })
      .getByRole("link", { name: "Restore job can read every bucket" });
    await expect(risk).toHaveAttribute("href", "/p/ops/insights#finding-security-R-OPS-1");
    await expect(page.locator("#finding-security-R-OPS-1")).toBeVisible();
    await expect(summary).toContainText("Scope the restore job to its bucket");
    await summary.getByText("Earlier summaries (1)").click();
    await expect(summary).toContainText("Two security risks open, one high.");

    await page.goto("/p/ai/insights");
    await expect(page.getByRole("region", { name: "State of the system" })).toContainText(
      "No weekly summary yet",
    );
  });

  test("project reviews: an earlier milestone-end review folds apart and its finding is decided", async ({
    page,
  }) => {
    let sent: unknown = null;
    await page.route(
      "**/api/projects/ops/system-reviews/milestone-m2-run1-architecture/findings/architecture-1/decision",
      (route) => {
        sent = route.request().postDataJSON();
        return route.fulfill({ json: { run: {}, ticket: null } });
      },
    );
    await page.goto("/p/ops/insights");
    const earlier = page.getByRole("region", { name: "Earlier milestone-end reviews" });
    await expect(earlier).toContainText("1 open");
    const finding = earlier.getByText("Two schedulers start restores", { exact: true });
    await expect(finding).toBeHidden();
    await earlier.getByText("Earlier milestone-end reviews").click();
    await expect(finding).toBeVisible();
    await expect(earlier.getByRole("link", { name: "M2: Backups" })).toHaveAttribute(
      "href",
      "/p/ops/m/m2",
    );
    await expect(earlier).toContainText("Backups meet M2's outcome.");
    await earlier.getByRole("button", { name: "Create ticket" }).click();
    await expect.poll(() => sent).toEqual({ decision: "ticket" });
  });

  test("project reviews: a skipped week shows why, beside the last review, and isn't stale", async ({
    page,
  }) => {
    await page.goto("/p/ops/insights");
    const audit = page.getByRole("region", { name: "Merged PR audit" });
    await expect(audit).toContainText(/Skipped, week of \d{4}-\d{2}-\d{2}\. No changes this week:/);
    await expect(audit).toContainText("20 days ago");
    await expect(audit).toContainText("Three merged PRs did what their tickets asked.");
    await expect(audit.getByText("Stale", { exact: true })).toHaveCount(0);
    await page.goto("/all/insights");
    await expect(
      page.getByRole("link", {
        name: /^OPS Merged PR audit: Pass, 20 days ago, skipped, week of \d{4}-\d{2}-\d{2}$/,
      }),
    ).toContainText("No changes");
  });

  test("project reviews: Create ticket sends the decision", async ({ page }) => {
    let sent: unknown = null;
    await page.route(
      "**/api/projects/ops/system-reviews/security-ops-infra-12/findings/R-OPS-1/decision",
      (route) => {
        sent = route.request().postDataJSON();
        return route.fulfill({ json: { run: {}, ticket: null } });
      },
    );
    await page.goto("/p/ops/insights");
    const security = page.getByRole("region", { name: "Security" });
    await security.getByRole("button", { name: "Create ticket" }).click();
    await expect.poll(() => sent).toEqual({ decision: "ticket" });
  });

  test("project reviews: Dismiss asks for a reason", async ({ page }) => {
    let sent: unknown = null;
    await page.route("**/api/projects/ops/system-reviews/*/findings/*/decision", (route) => {
      sent = route.request().postDataJSON();
      return route.fulfill({ json: { run: {}, ticket: null } });
    });
    await page.goto("/p/ops/insights");
    const security = page.getByRole("region", { name: "Security" });
    await security.getByRole("button", { name: "Dismiss…" }).click();
    const dismiss = security.getByRole("button", { name: "Dismiss", exact: true });
    await expect(dismiss).toBeDisabled();
    await security.getByLabel("Reason to dismiss").fill("Scoped to the backup role.");
    await dismiss.click();
    await expect
      .poll(() => sent)
      .toEqual({ decision: "dismiss", reason: "Scoped to the backup role." });
  });

  test("all reviews: a grid of projects by type, each cell linking to its card", async ({
    page,
  }) => {
    await page.goto("/all/insights");
    const grid = page.getByRole("table", { name: "Reviews by project" });
    await expect(grid.getByRole("columnheader")).toHaveText([
      "Project",
      "This week",
      "Architecture",
      "Security",
      "Design",
      "Product",
      "Merged PR audit",
    ]);
    const cell = grid.getByRole("link", {
      name: /^OPS Security: Concerns, 3 days ago, 1 open, open findings 2 to 1 over 12 weeks$/,
    });
    await expect(cell).toHaveAttribute("href", "/p/ops/insights#review-security");
    // AI-592: a sparkline of open findings where the type has two runs.
    await expect(cell.locator("[data-sparkline]")).toHaveAttribute(
      "aria-label",
      /^Open findings, last 12 weeks: (\d+, )*2(, 1)+$/,
    );
    await expect(
      grid.getByRole("link", { name: /^OPS Architecture/ }).locator("[data-sparkline]"),
    ).toHaveCount(0);
    await expect(
      grid.getByRole("link", { name: /^AI Design: no recurring review yet$/ }),
    ).toBeVisible();
    // AI-593: each project's latest weekly summary health links to the summary.
    const summary = grid.getByRole("link", { name: /^OPS summary, week of 2026-11-02/ });
    await expect(summary).toContainText("Watch");
    await expect(summary).toHaveAttribute("href", "/p/ops/insights#summary");
    await expect(grid.locator('[data-cell="AI-summary"]')).toHaveText("No summary yet");
    await expectShellLoaded(page);
  });
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("phone project reviews fit and keep touch targets", async ({ page }) => {
    await page.goto("/p/ops/insights");
    await expect(
      page.getByRole("region", { name: "Security" }).getByText("Restore job can read every bucket"),
    ).toBeVisible();
    await expect(page.getByRole("region", { name: "State of the system" })).toBeVisible();
    await expectPageFits(page);
    await expectTouchTargets(page.getByRole("region", { name: "Security" }));
  });
});
