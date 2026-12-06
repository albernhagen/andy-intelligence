import { expect } from "@playwright/test";
import { test } from "./test";
import { openScreen } from "./open-screen";
import { SCREENS } from "./screens";

/**
 * AI-484: the Brief page edits the brief with the setup step's caps and holds a second edit while
 * the brief PR is open. Writes are served (brief-fixtures.ts), so the fake API never changes.
 */

const screen = SCREENS.find((s) => s.name === "brief")!;

test("brief: an over-cap answer holds the save; a valid edit opens a PR and holds the next", async ({
  page,
}) => {
  await openScreen(page, screen);
  await page.getByRole("button", { name: "Edit the brief" }).click();
  const vision = page.getByLabel("Vision");
  await expect(vision).toHaveValue(/agents refine, build and merge/);
  const save = page.getByRole("button", { name: "Propose the change" });

  await vision.fill(Array.from({ length: 201 }, (_, i) => `w${i}`).join(" "));
  await expect(page.getByText(/Vision is 201 words; cut 1/)).toBeVisible();
  await expect(save).toBeDisabled();

  await vision.fill("Agents build every approved milestone overnight.");
  await expect(save).toBeEnabled();
  await save.click();

  await expect(page.getByText("Brief PR #612 is open.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Open PR #612" })).toHaveAttribute(
    "href",
    /pull\/612$/,
  );
  await expect(page.getByRole("button", { name: "Edit the brief" })).toBeDisabled();
});
