import { test } from "./test";

/** AI-599: the shared fixture fails a test whose write no route served (e2e/test.ts). */
test("a write that would reach the shared fake API fails the test", async ({ page }) => {
  test.fail(true, "the fixture refuses the write and fails at teardown");
  await page.goto("/");
  await page.evaluate(() => fetch("/api/projects/ai/tickets", { method: "POST", body: "{}" }));
});
