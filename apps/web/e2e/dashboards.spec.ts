import { test } from "./test";
import { expect } from "./screen-expect";
import { expectShellLoaded } from "./shell";
import { mockDashboards, settleCharts } from "./dashboard-fixtures";

/** AI-117: M4.10: Dashboards screen, over the fixed dashboard in dashboard-fixtures.ts. */

test("dashboards: a project's eight weeks", async ({ page }) => {
  await mockDashboards(page);
  await page.goto("/p/ai/insights/metrics");
  await expect(page.getByRole("region", { name: "Most expensive agent tasks" })).toBeVisible();
  await expectShellLoaded(page);
  // AI-623: unknown cost says why; a post-deploy check links the tickets it verified.
  await expect(page.getByText("with unknown cost (", { exact: false }).first()).toBeVisible();
  const costliest = page.getByRole("region", { name: "Most expensive agent tasks" });
  const verify = costliest.getByRole("row", { name: /Agent task · verify/ });
  await expect(verify.getByRole("link", { name: /^AI-3/ })).toBeVisible();
  await expect(verify.getByRole("link", { name: /^AI-1/ })).toBeVisible();
  await expect(page.getByText("18 deployments")).toBeVisible();
  // AI-676: chat turns cut off at the output cap, per step.
  const capped = page.getByRole("region", { name: "Chat turns cut off at the output cap" });
  await expect(capped.getByRole("row", { name: "epic-chat 24 3" })).toBeVisible();
  // AI-257: the Paid spend panel has loaded (the fake ledger is empty, so $0.00).
  const spend = page.getByRole("region", { name: "Paid spend" });
  await expect(spend.getByRole("row", { name: /^All projects/ })).toBeVisible();
  await expect(spend.getByText("No paid spend this month.")).toBeVisible();
  // AI-1351: the platform's cost this month against its $20 target; no hosting report in e2e.
  const platform = spend.getByRole("group", { name: "Platform cost this month" });
  await expect(platform).toContainText("This month: $0.00 of $20.00");
  await expect(platform).toContainText("Hosting not reported yet");
  // AI-1060: GitHub calls and agent task minutes per day, the last 14 days.
  await expect(page.getByRole("region", { name: "GitHub calls per day" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Agent task minutes per day" })).toBeVisible();
  await settleCharts(page);
  await expect(page).toShowScreen("dashboards.png");
});

test("dashboards: GitHub calls and agent task minutes per project, all projects", async ({
  page,
}) => {
  await mockDashboards(page);
  await page.goto("/all/insights/metrics");
  const totals = page.getByRole("table", { name: "Usage by project, last 14 days" });
  await expect(totals.getByRole("row", { name: /^AI / })).toBeVisible();
  await expect(totals.getByRole("row", { name: /^Platform 4\.2K —$/ })).toBeVisible();
  await expectShellLoaded(page);
});
