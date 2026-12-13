import { expect } from "@playwright/test";
import { test } from "./test";

/**
 * AI-528: Settings stays in the desktop sidebar on every screen: the project's sections (each a
 * deep link by hash, under "This project" (AI-862), then the pages for all projects. The page itself no longer repeats the
 * section list on a wide screen; a phone keeps its strip.
 */
test("settings nav: the sidebar's Settings group opens a project section from the board", async ({
  page,
}) => {
  await page.goto("/p/ai");
  const settings = page.getByRole("navigation", { name: "Settings" });
  await expect(settings.getByText("This project")).toBeVisible();
  await expect(
    page.locator("aside").getByRole("button", { name: /Andy Intelligence/ }),
  ).toBeVisible();

  await settings.getByRole("link", { name: "Limits" }).click();
  await expect(page).toHaveURL(/\/p\/ai\/settings#limits$/);
  await expect(
    page.getByRole("region", { name: "Settings" }).getByRole("heading", { name: "Limits" }),
  ).toBeVisible();
  await expect(settings.getByRole("link", { name: "Limits" })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await expect(settings.getByRole("link", { name: "Automation" })).not.toHaveAttribute(
    "aria-current",
    /.*/,
  );
  // One list of sections on a wide screen: the page's own strip is for phones.
  await expect(page.getByRole("navigation", { name: "Settings sections" })).toBeHidden();

  // Leaving settings keeps the group, collapsed if Andy collapsed it.
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Board", exact: true })
    .click();
  await expect(settings.getByRole("link", { name: "GitHub" })).toBeVisible();
  await page.getByRole("button", { name: "Settings" }).click();
  await expect(settings.getByRole("link", { name: "GitHub" })).toBeHidden();
  await page.reload();
  await expect(page.getByRole("button", { name: "Settings" })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
});
