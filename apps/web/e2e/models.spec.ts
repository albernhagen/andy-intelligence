import { test } from "@playwright/test";
import { expect } from "./screen-expect";

/**
 * AI-243: M9.8, rebuilt by AI-376: Models. The default routing (only the Claude subscription on)
 * from the seeded fake API, with a fallback route added to Fast on OpenRouter (off), so it says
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
  await sheet.getByRole("radio", { name: /OpenCode/ }).click();
  await sheet.getByRole("radio", { name: /OpenRouter/ }).click();
  await sheet.getByRole("textbox", { name: "Fast route 2 model" }).fill("gemini-flash");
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
  // AI-531: each step started in the web app runs inline by default; agent is one click.
  const modes = section.getByRole("region", { name: "Inline or agent" });
  const brief = modes.getByRole("group", { name: "Project brief runs" });
  await expect(brief.getByRole("button", { name: "Inline" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(modes.getByRole("listitem")).toHaveCount(4);
  await expect(section).toShowScreen("project-routing.png");
});
