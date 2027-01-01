import { type Page } from "@playwright/test";
import type { Ticket } from "@andy/contracts";
import { CHECK_LINE } from "@andy/domain";
import { expect } from "./screen-expect";
import { expectPageFits, expectTouchTargets } from "./phone";
import { SEED_NOW, test } from "./test";

/**
 * AI-1511: a project's hand checks are one inbox row that opens the list of steps. The read is
 * answered here, not seeded: the fake API is shared by every spec.
 */
const STEPS = [
  "After the deploy, check the install note on a real iPhone",
  "Try the phone's share sheet from a ticket",
  "Listen to one notification with the phone locked",
];

/** Adds the hand checks to the inbox read; a step moved to Done leaves it, as the API does. */
async function withHandChecks(page: Page) {
  const done = new Set<string>();
  await page.route("**/api/needs-you", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { tickets: Ticket[] };
    const seed = body.tickets.find((t) => t.projectId === "ops");
    const checks = STEPS.map((step, i) => ({
      ...seed!,
      id: `00000000-0000-4000-8000-00000000000${i}`,
      key: `OPS-9${i}`,
      title: step,
      type: "chore",
      stage: "backlog",
      rank: `000000009${i}`,
      body: `**Step:** ${step}\n\n${CHECK_LINE}`,
      needsAttention: true,
      needsYouReason: {
        kind: "system",
        cause: "todo",
        note: `A step the build of OPS-1 left for you: ${step}`,
        at: SEED_NOW.toISOString(),
      },
    }));
    const tickets = [...body.tickets, ...checks.filter((t) => !done.has(t.id))];
    await route.fulfill({ response, json: { ...body, tickets } });
  });
  await page.route(/\/tickets\/00000000-[^/]+\/stage$/, async (route) => {
    done.add(/tickets\/([^/]+)\/stage/.exec(route.request().url())![1]!);
    await route.fulfill({ json: {} });
  });
}

test("inbox: a project's hand checks are one row, each with Move to Done", async ({ page }) => {
  await withHandChecks(page);
  await page.goto("/p/ops/inbox");
  await page.getByRole("button", { name: "Ops: 3 things to try", exact: true }).click();
  const list = page.getByRole("list", { name: "Things to try" });
  await expect(list.getByRole("listitem")).toHaveCount(3);
  await expect(page).toShowScreen("inbox-hand-checks.png");
  // The first step names the row; settling it keeps the others in one row, still open.
  await list.getByRole("button", { name: "Move to Done: OPS-90" }).click();
  await expect(
    page.getByRole("button", { name: "Ops: 2 things to try", exact: true }),
  ).toBeVisible();
  await expect(list.getByRole("listitem")).toHaveCount(2);
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test("inbox: hand checks fit the phone with full-size buttons", async ({ page }) => {
    await withHandChecks(page);
    await page.goto("/p/ops/inbox");
    const row = page.getByRole("article", { name: "Ops: 3 things to try" });
    const next = page.getByRole("button", { name: "Next" });
    await expect(next).toBeVisible();
    for (let i = 0; i < 10 && !(await row.isVisible()); i++) await next.tap();
    await expect(row).toBeVisible();
    await expectPageFits(page);
    await expectTouchTargets(row);
    await expect(row).toShowScreen("phone-inbox-hand-checks.png");
  });
});
