import { test } from "./test";
import { expect } from "./screen-expect";
import { expectPageFits } from "./phone";

/**
 * AI-1578: PRs in To merge that conflict with main after another merge: one being updated, one
 * whose update stopped. The rows are added to the fake API's answer, so its shared seed stays.
 */
const merge = (number: number, title: string, more: object) => ({
  projectId: "ops",
  ticketKey: `OPS-${number}`,
  ticketTitle: title,
  prNumber: number,
  prUrl: `https://github.com/albernhagen/ops/pull/${number}`,
  mergeMode: "all-clean",
  reasons: ["kept_path"],
  note: { whatChanged: "Backups run nightly.", howItWorks: null, needsYou: null },
  queue: null,
  evidence: null,
  protectedFiles: ["infra/backup.tf"],
  ...more,
});

test.beforeEach(async ({ page }) => {
  await page.route("**/api/needs-you", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as object;
    const merges = [
      merge(901, "Nightly backups", { state: "updating" }),
      merge(902, "Rotate the signing key", {
        state: "updating",
        updateStopped: "The update from main stopped: both sides change the key's name.",
      }),
      merge(903, "Alert on failed backups", { state: "ready" }),
    ];
    const json = { ...body, waitingMerges: { merges, truncated: false } };
    await route.fulfill({ response, json });
  });
});

test("inbox: a PR being updated from main", async ({ page }) => {
  await page.goto("/p/ops/inbox");
  const group = page.getByRole("region", { name: "To merge" });
  await expect(group.getByRole("heading")).toHaveText("To merge 1");
  await expect(group.getByRole("button", { name: /^OPS-902/ })).toContainText("stopped");
  await group.getByRole("button", { name: /^OPS-901/ }).click();
  const card = page.getByRole("article", { name: /^OPS-901/ });
  await expect(card.getByRole("status")).toContainText("Being updated from main");
  await expect(card.getByRole("link", { name: /Review and merge/ })).toHaveCount(0);
  await expect(page.locator("main")).toShowScreen("inbox-updating.png");
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test("phone inbox: a PR being updated from main", async ({ page }) => {
    await page.goto("/p/ops/inbox");
    await page.getByRole("button", { name: "Next" }).tap();
    const card = page.getByRole("article", { name: /^OPS-901/ });
    await expect(card.getByRole("status")).toBeVisible();
    await expectPageFits(page);
    await expect(page.locator("main section").first()).toShowScreen("phone-inbox-updating.png");
  });
});
