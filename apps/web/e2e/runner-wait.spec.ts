import type { Route } from "@playwright/test";
import type { BoardTicket, Run } from "@andy/contracts";
import { expectPageFits } from "./phone";
import { expect } from "./screen-expect";
import { test } from "./test";

/**
 * AI-1495: a build whose agent job is still queued on GitHub. The seed's build task (AI-7: Run
 * cost on cards) is running, so its responses are rewritten to wait for a runner.
 */

test.use({ viewport: { width: 390, height: 844 } });

const waiting = <T extends object>(run: T): T => ({
  ...run,
  runnerWaitSince: "2026-11-04T14:52:00.000Z",
});

test("phone: a build whose job is queued on GitHub waits for a runner", async ({ page }) => {
  const rewrite = async (route: Route) => {
    const response = await route.fetch();
    const body = (await response.json()) as Run | Run[];
    const patch = (r: Run) => (r.step === "build" ? waiting(r) : r);
    await route.fulfill({ response, json: Array.isArray(body) ? body.map(patch) : patch(body) });
  };
  await page.route("**/api/projects/ai/tickets/*/runs", rewrite);
  await page.route("**/api/projects/ai/runs/*", rewrite);
  await page.route("**/api/projects/ai/board", async (route) => {
    const response = await route.fetch();
    const tickets = (await response.json()) as BoardTicket[];
    const json = tickets.map((t) =>
      t.key === "AI-7" && t.summary.run
        ? { ...t, summary: { ...t.summary, run: waiting(t.summary.run) } }
        : t,
    );
    await route.fulfill({ response, json });
  });
  await page.goto("/p/ai/t/AI-7");
  const panel = page.getByRole("dialog", { name: /^AI-7: / });
  await expect(panel.getByText(/Build waiting for a GitHub runner/).first()).toBeVisible();
  await expectPageFits(page);
  await page.screenshot({ path: "test-results/shots/runner-wait-ticket.png" });

  await panel.getByRole("link", { name: "Agent task · build" }).click();
  const task = page.getByRole("article", { name: "Agent task" });
  await expect(task.getByText(/^Waiting for a GitHub runner · /)).toBeVisible();
  await expect(task.getByText(/^(Running|Building now)/)).toHaveCount(0);
  await expectPageFits(page);
  await page.screenshot({ path: "test-results/shots/runner-wait-task.png" });
});
