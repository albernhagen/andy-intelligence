import { test } from "./test";
import { expect } from "./screen-expect";

/**
 * AI-243: M9.8, rebuilt by AI-376: Models. The default routing (only the Claude subscription on)
 * from the seeded fake API, with a fallback route added to Fast on the Claude API (off), so it says
 * "Skipped: provider off" and the save bar shows one unsaved change, as in the approved mockup.
 * The image holds the routing form only, not the shell.
 */
test("models: global routing with a skipped fallback and the save bar", async ({ page }) => {
  await page.goto("/settings/models");
  const form = page.getByRole("form", { name: "Global routing" });
  const fast = form.getByRole("region", { name: "Tier Fast" });
  await expect(fast.getByText("Runs now")).toBeVisible();
  await fast.getByRole("button", { name: "Add a fallback route" }).click();
  const sheet = page.getByRole("dialog");
  await sheet.getByRole("radio", { name: /Claude API/ }).click();
  await sheet.getByRole("button", { name: "Haiku" }).click();
  await sheet.getByRole("button", { name: "Done" }).click();
  await expect(sheet).toBeHidden();
  await expect(fast.getByText("Skipped: provider off")).toBeVisible();
  await expect(form.getByText("1 unsaved change")).toBeVisible();
  await expect(form).toShowScreen("models.png");
});

/**
 * AI-435: a project's routing lives in its settings (Models, AI-507). Project AI uses the global
 * defaults, with the Claude API locked on. The image holds the section only.
 */
test("project routing: AI's routing section with the Claude API locked on", async ({ page }) => {
  await page.goto("/p/ai/settings#models");
  const section = page.getByRole("region", { name: "Models" });
  await expect(section.getByText("Runs now").first()).toBeVisible();
  await expect(section.getByRole("switch", { name: "Claude API on" })).toBeDisabled();
  // AI-777: five step groups, each with one tier; Building runs by ticket size.
  const steps = section.getByRole("region", { name: "Steps" });
  const building = steps.getByRole("group", { name: "Building tier" });
  await expect(building.getByRole("button", { name: "By size" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // AI-1046: the weekly reviews run on Frontier unless the project moves them.
  const weekly = steps.getByRole("group", { name: "Weekly reviews tier" });
  await expect(weekly.getByRole("button", { name: "Frontier" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(section.getByRole("region", { name: "Inline or agent" })).toHaveCount(0);
  await expect(section).toShowScreen("project-routing.png");
});
