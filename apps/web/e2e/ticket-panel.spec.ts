import { expect } from "@playwright/test";
import { test } from "./test";
import { expectShellLoaded } from "./shell";

/**
 * AI-474: a click outside the ticket panel closes it, as Esc does; a click on another card opens
 * that ticket instead, and a click inside the panel keeps it open.
 */

test.beforeEach(async ({ page }) => {
  await page.goto("/p/ai/t/AI-1");
  await expectShellLoaded(page);
  await expect(page.getByRole("dialog", { name: /^AI-1: / })).toBeVisible();
});

test("a click on the board outside the ticket panel closes it", async ({ page }) => {
  const panel = page.getByRole("dialog", { name: /^AI-1: / });
  await panel.getByRole("heading", { name: "Description" }).click();
  await expect(panel).toBeVisible();

  await page.getByRole("heading", { name: "Board", level: 2 }).click();
  await expect(panel).toBeHidden();
  await expect(page).toHaveURL(/\/p\/ai$/);
});

test("a click on another card switches the panel to that ticket", async ({ page }) => {
  const card = page.getByRole("region", { name: "Backlog" }).getByRole("link").first();
  const key = ((await card.textContent()) ?? "").match(/[A-Z]+-\d+/)![0];
  expect(key).not.toBe("AI-1");
  await card.click();
  await expect(page.getByRole("dialog", { name: new RegExp(`^${key}: `) })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/p/ai/t/${key}$`));
});
